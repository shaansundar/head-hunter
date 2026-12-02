import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import {
  and,
  buildMasterProfile,
  desc,
  enqueue,
  eq,
  getDb,
  getPool,
  getSetting,
  inArray,
  isNotNull,
  jobPostings,
  lt,
  matches,
  profileToContext,
  publish,
  tracks,
} from "@hh/db";
import {
  type BatchRequest,
  extract,
  isUsageLimitError,
  llmProvider,
  registerBatchHandler,
  resolveModel,
  submitBatch,
} from "@hh/llm";
import YAML from "yaml";
import { z } from "zod";
import { registerEval } from "./evals";
import { prompt } from "./prompts";
import { registerAgent } from "./registry";

const sub = (max: number) => z.number().min(0).max(max);

export const MatchScore = z.object({
  eligibility: z.enum(["eligible", "ineligible", "unclear"]),
  eligibilityReason: z.string(),
  score: z.number(),
  subscores: z.object({
    trackAlignment: sub(25),
    skillsCoverage: sub(25),
    seniorityFit: sub(15),
    domainRelevance: sub(10),
    locationFit: sub(10),
    compFit: sub(5),
    companySignal: sub(10),
  }),
  mustHaveGaps: z.array(z.string()),
  strengths: z.array(z.string()),
  redFlags: z.array(z.string()),
  pivotAngle: z.string(),
  keywords: z.array(z.string()),
  confidence: z.number(),
});
export type MatchScore = z.infer<typeof MatchScore>;

const MAX: Record<keyof MatchScore["subscores"], number> = {
  trackAlignment: 25,
  skillsCoverage: 25,
  seniorityFit: 15,
  domainRelevance: 10,
  locationFit: 10,
  compFit: 5,
  companySignal: 10,
};

/** Score = sum of clamped subscores (so a model's arithmetic slip never changes the tier). */
export function totalScore(s: MatchScore["subscores"]): number {
  return Math.round(
    (Object.keys(MAX) as (keyof typeof MAX)[]).reduce((sum, k) => sum + Math.max(0, Math.min(MAX[k], s[k] ?? 0)), 0),
  );
}

export function tierFor(score: number, eligibility: string, t: { tierA: number; tierB: number }): "A" | "B" | "C" {
  if (eligibility === "ineligible") return "C";
  return score >= t.tierA ? "A" : score >= t.tierB ? "B" : "C";
}

type Match = typeof matches.$inferSelect;
type Track = typeof tracks.$inferSelect;
type Posting = typeof jobPostings.$inferSelect;

/** Stable, rarely-changing context: profile + location policy + track (cache breakpoint 2). */
export async function scorerContext(track: Track): Promise<string> {
  const p = await buildMasterProfile();
  const policy = await getSetting("location_policy");
  return [
    profileToContext(p, { includeLogistics: false }),
    `## Location policy\n${YAML.stringify(policy)}`,
    `## Target track: ${track.title} (${track.seniority}, ${track.family})\nSearch: ${JSON.stringify(track.search)}\nAngle: ${String((track.hypothesis as { resumeAngle?: string }).resumeAngle ?? "")}`,
  ].join("\n\n");
}

/** Latest verdicts on this track as few-shot exemplars (placed after the cache breakpoint). */
export async function exemplars(trackId: string, n = 8): Promise<string> {
  const rows = await getDb()
    .select({
      title: jobPostings.title,
      company: jobPostings.companyName,
      verdict: matches.userVerdict,
      reason: matches.verdictReason,
      score: matches.score,
    })
    .from(matches)
    .innerJoin(jobPostings, eq(jobPostings.id, matches.postingId))
    .where(and(eq(matches.trackId, trackId), isNotNull(matches.userVerdict)))
    .orderBy(desc(matches.verdictAt))
    .limit(n);
  if (!rows.length) return "";
  return `## The candidate's recent verdicts on this track\n${rows
    .map(
      (r) =>
        `- ${r.title} @ ${r.company} → ${r.verdict}${r.reason ? ` (${r.reason})` : ""}${r.score !== null ? `; scored ${r.score}` : ""}`,
    )
    .join("\n")}`;
}

export function postingTask(p: Posting): string {
  return [
    `<posting>`,
    `Title: ${p.title}`,
    `Company: ${p.companyName}`,
    `Locations: ${p.locations.map((l) => l.raw).join("; ") || "not stated"}`,
    `Workplace: ${p.workplace}`,
    `Remote scope: ${p.remoteScope ? JSON.stringify(p.remoteScope) : "n/a"}`,
    `Salary: ${p.salary ? JSON.stringify(p.salary) : "not stated"}`,
    `Posted: ${p.postedAt?.toISOString().slice(0, 10) ?? "unknown"}`,
    "",
    p.descriptionMd.slice(0, 12_000),
    `</posting>`,
    "Score this posting for the target track.",
  ].join("\n");
}

/** Applies a score: tier, eligibility, status; posting → scored → shortlisted/archived once all its matches are in. */
export async function applyScore(matchId: string, s: MatchScore, runId: string | null): Promise<Match> {
  const thresholds = await getSetting("scoring");
  const score = totalScore(s.subscores);
  const tier = tierFor(score, s.eligibility, thresholds);
  const [m] = await getDb()
    .update(matches)
    .set({
      score,
      subscores: s.subscores,
      tier,
      eligibility: s.eligibility,
      rationale: { ...s, score },
      scorerRunId: runId,
      status: "scored",
    })
    .where(eq(matches.id, matchId))
    .returning();
  // The posting is settled when every active track's match is scored (inactive tracks' matches don't count).
  const all = await getDb()
    .select({ m: matches, trackStatus: tracks.status })
    .from(matches)
    .innerJoin(tracks, eq(tracks.id, matches.trackId))
    .where(eq(matches.postingId, m!.postingId))
    .then((rows) => rows.filter((r) => r.trackStatus === "active" || r.m.id === matchId).map((r) => r.m));
  if (all.every((x) => x.status === "scored")) {
    const best = all.some((x) => (x.tier === "A" || x.tier === "B") && x.eligibility !== "ineligible");
    await getDb()
      .update(jobPostings)
      .set({
        status: best ? "shortlisted" : "archived",
        eligibility: all.some((x) => x.eligibility === "eligible") ? "eligible" : s.eligibility,
      })
      .where(eq(jobPostings.id, m!.postingId));
  } else {
    await getDb().update(jobPostings).set({ status: "scored" }).where(eq(jobPostings.id, m!.postingId));
  }
  await publish({ type: "match.scored", matchId, postingId: m!.postingId, tier });
  // Tier A packages build automatically for active tracks (SPEC §6.1); tier B waits for a request.
  if (tier === "A" && s.eligibility !== "ineligible") {
    const [t] = await getDb().select({ status: tracks.status }).from(tracks).where(eq(tracks.id, m!.trackId)).limit(1);
    if (t?.status === "active" && (await getSetting("packaging")).autoTierA) {
      await enqueue("package.build", { matchId }, { singletonKey: `pkg:${m!.postingId}` });
    }
  }
  return m!;
}

async function loadMatch(matchId: string) {
  const [m] = await getDb().select().from(matches).where(eq(matches.id, matchId)).limit(1);
  if (!m) throw new Error(`match ${matchId} not found`);
  const [p] = await getDb().select().from(jobPostings).where(eq(jobPostings.id, m.postingId)).limit(1);
  const [t] = await getDb().select().from(tracks).where(eq(tracks.id, m.trackId)).limit(1);
  if (!p || !t) throw new Error("posting or track missing");
  return { m, p, t };
}

/** Synchronous scoring (user-triggered or urgent): `job.score.now`. */
export async function scoreNow(matchId: string) {
  const { m, p, t } = await loadMatch(matchId);
  const ex = await exemplars(t.id);
  const res = await extract({
    agent: "scorer",
    prompt: prompt("scorer"),
    schema: MatchScore,
    context: await scorerContext(t),
    content: `${ex ? `${ex}\n\n` : ""}${postingTask(p)}`,
    entityRef: { kind: "match", id: m.id },
    input: { matchId, postingId: p.id, trackId: t.id },
    maxTokens: 8000,
  });
  if (res.status === "succeeded" && res.output) await applyScore(m.id, res.output, res.runId);
  else await getDb().update(matches).set({ status: "failed" }).where(eq(matches.id, m.id));
  return res;
}

export const SCORING_PURPOSE = "scoring";
export const customIdFor = (matchId: string) => `m_${matchId}`;

/** Pending matches whose track is active: a paused or retired track's matches wait (ADR 008). */
async function pendingActiveMatches(limit: number) {
  return getDb()
    .select({ m: matches })
    .from(matches)
    .innerJoin(tracks, eq(tracks.id, matches.trackId))
    .where(and(eq(matches.status, "pending"), eq(tracks.status, "active")))
    .limit(limit)
    .then((rows) => rows.map((r) => r.m));
}

/** Postings per Claude Code scoring call (ADR 005). */
export const GROUP_SIZE = 10;

export const GroupScore = z.object({
  results: z.array(z.object({ id: z.string(), score: MatchScore })),
});

/** How long a match may sit `queued` with nothing scoring it before it goes back to `pending`. */
export const STUCK_QUEUED_MS = 2 * 3600_000;

/**
 * Matches left `queued` by a scoring job that died (the worker was stopped mid-call past the job's retries) go back
 * to `pending`, so the next run picks them up. Only while nothing is scoring: no `scoring.group` job queued, deferred
 * or running, and no open scoring batch. Returns how many were released.
 */
export async function releaseStuckScoring(now = new Date(), olderThanMs = STUCK_QUEUED_MS): Promise<number> {
  const { rows } = await getPool().query<{ busy: boolean }>(
    `select exists (select 1 from pgboss.job where name = 'scoring.group' and state in ('created', 'retry', 'active'))
         or exists (select 1 from llm_batches where purpose = $1 and status <> 'ended') as busy`,
    [SCORING_PURPOSE],
  );
  if (rows[0]?.busy) return 0;
  const released = await getDb()
    .update(matches)
    .set({ status: "pending" })
    .where(and(eq(matches.status, "queued"), lt(matches.updatedAt, new Date(now.getTime() - olderThanMs))))
    .returning({ id: matches.id });
  return released.length;
}

/**
 * Hourly scoring (SPEC §8.6, ADR 009): new matches are scored within the hour they're found. On Claude Code there
 * are no Message Batches: pending matches are grouped by track, up to GROUP_SIZE per call, each group a
 * `scoring.group` job. On the API provider: one Message Batch (50% price). Matches already queued are skipped, so
 * runs never overlap; stuck ones are released first.
 */
export async function submitScoringBatch(limit = 500) {
  const released = await releaseStuckScoring();
  if ((await llmProvider()) === "claude_code") {
    const groups = await queueScoringGroups(limit);
    return {
      provider: "claude_code" as const,
      groups: groups.length,
      matches: groups.flat().length,
      batch: null,
      released,
    };
  }
  const batch = await submitApiScoringBatch(limit);
  return { provider: "api" as const, groups: 0, matches: batch?.requestCount ?? 0, batch, released };
}

/** Groups pending matches per track (≤ GROUP_SIZE each), marks them queued and enqueues one job per group. */
export async function queueScoringGroups(limit = 500, size = GROUP_SIZE): Promise<string[][]> {
  const pending = await pendingActiveMatches(limit);
  const byTrack = new Map<string, string[]>();
  for (const m of pending) byTrack.set(m.trackId, [...(byTrack.get(m.trackId) ?? []), m.id]);
  const groups: string[][] = [];
  for (const ids of byTrack.values()) {
    for (let i = 0; i < ids.length; i += size) groups.push(ids.slice(i, i + size));
  }
  for (const g of groups) {
    await getDb().update(matches).set({ status: "queued" }).where(inArray(matches.id, g));
    await enqueue("scoring.group", { matchIds: g });
  }
  if (groups.length) await publish({ type: "scoring.queued", groups: groups.length, matches: pending.length });
  return groups;
}

export function groupTask(items: { id: string; p: Posting }[]): string {
  return [
    `Score each of the ${items.length} postings below for the target track, independently, as if each were the only one.`,
    "Return exactly one entry in `results` per posting, with its id.",
    "",
    ...items.map(({ id, p }) =>
      postingTask(p)
        .replace("<posting>", `<posting id="${id}">`)
        .replace(/\nScore this posting for the target track\.$/, ""),
    ),
  ].join("\n");
}

/**
 * One Claude Code call for up to GROUP_SIZE matches of one track. A posting missing from the answer goes back to
 * `pending` (the next hourly run picks it up). A usage limit leaves the group queued: the job re-runs at the reset.
 */
export async function scoreGroup(matchIds: string[]) {
  const ms = await getDb().select().from(matches).where(inArray(matches.id, matchIds));
  const todo = ms.filter((m) => m.status === "queued" || m.status === "pending");
  if (!todo.length) return { scored: 0, missing: 0, status: "nothing to do" };
  const trackId = todo[0]!.trackId;
  const [t] = await getDb().select().from(tracks).where(eq(tracks.id, trackId)).limit(1);
  if (!t) throw new Error(`track ${trackId} missing`);
  const items: { id: string; m: Match; p: Posting }[] = [];
  for (const m of todo.filter((x) => x.trackId === trackId)) {
    const [p] = await getDb().select().from(jobPostings).where(eq(jobPostings.id, m.postingId)).limit(1);
    if (p) items.push({ id: customIdFor(m.id), m, p });
  }
  const ex = await exemplars(t.id);
  let res: Awaited<ReturnType<typeof extract<z.infer<typeof GroupScore>>>>;
  try {
    res = await extract({
      agent: "scorer",
      prompt: prompt("scorer"),
      schema: GroupScore,
      context: await scorerContext(t),
      content: `${ex ? `${ex}\n\n` : ""}${groupTask(items)}`,
      input: { matchIds: items.map((i) => i.m.id), trackId: t.id },
      maxTokens: 32_000,
    });
  } catch (err) {
    if (!isUsageLimitError(err)) {
      await getDb()
        .update(matches)
        .set({ status: "pending" })
        .where(
          inArray(
            matches.id,
            items.map((i) => i.m.id),
          ),
        );
    }
    throw err;
  }
  const got = new Map((res.output?.results ?? []).map((r) => [r.id, r.score]));
  let scored = 0;
  const missing: string[] = [];
  for (const it of items) {
    const sc = got.get(it.id);
    if (res.status === "succeeded" && sc) {
      await applyScore(it.m.id, sc, res.runId);
      scored++;
    } else missing.push(it.m.id);
  }
  if (missing.length) await getDb().update(matches).set({ status: "pending" }).where(inArray(matches.id, missing));
  return { scored, missing: missing.length, status: res.status, runId: res.runId };
}

/**
 * Scoring through Message Batches (50% price): one request per pending match, keyed by custom_id
 * (never by position). Batches cannot take `fallbacks`; a refused result is rescored synchronously.
 */
export async function submitApiScoringBatch(limit = 500) {
  const pending = await pendingActiveMatches(limit);
  if (!pending.length) return null;
  const { model, effort } = await resolveModel("scorer");
  const system = [
    { type: "text" as const, text: prompt("scorer").text, cache_control: { type: "ephemeral" as const } },
  ];
  const format = zodOutputFormat(MatchScore);
  const trackCache = new Map<string, { t: Track; ctx: string; ex: string }>();
  const requests: BatchRequest[] = [];
  for (const m of pending) {
    let tc = trackCache.get(m.trackId);
    if (!tc) {
      const [t] = await getDb().select().from(tracks).where(eq(tracks.id, m.trackId)).limit(1);
      if (!t) continue;
      tc = { t, ctx: await scorerContext(t), ex: await exemplars(t.id) };
      trackCache.set(m.trackId, tc);
    }
    const [p] = await getDb().select().from(jobPostings).where(eq(jobPostings.id, m.postingId)).limit(1);
    if (!p) continue;
    requests.push({
      custom_id: customIdFor(m.id),
      params: {
        model,
        max_tokens: 8000,
        system,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `<candidate_context>\n${tc.ctx}\n</candidate_context>`,
                cache_control: { type: "ephemeral", ttl: "1h" },
              },
              { type: "text", text: `${tc.ex ? `${tc.ex}\n\n` : ""}${postingTask(p)}` },
            ],
          },
        ],
        output_config: { effort, format: { type: format.type, schema: format.schema } },
      } as BatchRequest["params"],
    });
  }
  const batch = await submitBatch(SCORING_PURPOSE, requests, { matches: requests.length });
  await getDb()
    .update(matches)
    .set({ status: "queued" })
    .where(
      inArray(
        matches.id,
        pending.map((m) => m.id),
      ),
    );
  return batch;
}

registerBatchHandler(SCORING_PURPOSE, {
  agent: "scorer",
  promptVersion: prompt("scorer").version,
  onResult: async (customId, entry, runId) => {
    const matchId = customId.replace(/^m_/, "");
    if (entry.result.type !== "succeeded" || entry.result.message.stop_reason === "refusal") {
      await enqueue("job.score.now", { matchId });
      return;
    }
    const text = entry.result.message.content.find((b) => b.type === "text");
    const parsed = MatchScore.safeParse(text && "text" in text ? JSON.parse(text.text) : null);
    if (!parsed.success) {
      await enqueue("job.score.now", { matchId });
      return;
    }
    await applyScore(matchId, parsed.data, runId || null);
  },
});

registerAgent({
  name: "scorer",
  description: "A5: eligibility and fit score for one (posting, track) match.",
  input: z.object({ matchId: z.string() }),
  run: (input) => scoreNow(input.matchId),
});

/** Records the user's verdict (approve / skip + reason chip) for learning and the agreement metric. */
export async function setVerdict(matchId: string, verdict: "approve" | "skip", reason: string | null) {
  await getDb()
    .update(matches)
    .set({ userVerdict: verdict, verdictReason: reason, verdictAt: new Date() })
    .where(eq(matches.id, matchId));
  await publish({ type: "match.verdict", matchId, verdict });
}

/** Scorer agreement with the user's verdicts: A/B ↔ approve, C ↔ skip (SPEC §2 metric). */
export async function scorerAgreement(trackId?: string) {
  const rows = await getDb()
    .select({ tier: matches.tier, verdict: matches.userVerdict })
    .from(matches)
    .where(
      and(isNotNull(matches.userVerdict), isNotNull(matches.tier), trackId ? eq(matches.trackId, trackId) : undefined),
    );
  const agree = rows.filter((r) => (r.tier === "C") === (r.verdict === "skip")).length;
  return { labelled: rows.length, agree, agreement: rows.length ? agree / rows.length : null };
}

/**
 * Scorer eval (`pnpm eval scorer`): re-scores every posting the user labelled in the UI and reports agreement
 * (tier A/B ↔ approve, C ↔ skip). Target ≥ 70% on the first 50 labels (PLAN Phase 5), ≥ 80% later (SPEC §2).
 */
registerEval("scorer", {
  cases: async () => {
    const rows = await getDb().select().from(matches).where(isNotNull(matches.userVerdict)).limit(200);
    return rows.map((m) => ({ name: m.id, input: { matchId: m.id }, expect: m.userVerdict }));
  },
  run: async (c) => scoreNow((c.input as { matchId: string }).matchId),
  grade: async (c) => {
    const [m] = await getDb()
      .select()
      .from(matches)
      .where(eq(matches.id, (c.input as { matchId: string }).matchId))
      .limit(1);
    const predicted = m?.tier === "C" ? "skip" : "approve";
    const pass = predicted === c.expect;
    return {
      score: pass ? 1 : 0,
      pass,
      notes: `tier ${m?.tier} (${Math.round(m?.score ?? 0)}) vs verdict ${String(c.expect)}`,
    };
  },
  summarize: (rows) =>
    `Agreement: ${rows.length ? ((rows.filter((r) => r.g.pass).length / rows.length) * 100).toFixed(1) : "n/a"}% over ${rows.length} labelled postings`,
});
