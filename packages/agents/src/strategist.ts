import { cleanSearch, RoleHypothesis, sameRole, TrackSearch } from "@hh/core";
import {
  and,
  buildMasterProfile,
  createApproval,
  eq,
  getDb,
  getPool,
  getSetting,
  inArray,
  listFacts,
  profileToContext,
  tracks,
} from "@hh/db";
import { defineAgent, runAgent, tool } from "@hh/llm";
import YAML from "yaml";
import { z } from "zod";
import { prompt } from "./prompts";
import { registerAgent } from "./registry";

export const StrategyInput = z.object({ mode: z.enum(["initial", "weekly"]).default("initial") });
export type StrategyInput = z.infer<typeof StrategyInput>;

export const StrategyResult = z.object({
  hypotheses: z.array(RoleHypothesis),
  trackReviews: z.array(
    z.object({
      trackId: z.string(),
      recommendation: z.enum(["keep", "tune", "retire"]),
      reason: z.string(),
      searchChanges: TrackSearch.nullable(),
    }),
  ),
  notes: z.string(),
});
export type StrategyResult = z.infer<typeof StrategyResult>;

/** Counts postings in the system's own database that match a title/keyword set (SPEC §7.3 market signal). */
export async function marketStats(args: { titles: string[]; keywords: string[]; days?: number }) {
  const days = args.days ?? 30;
  const patterns = [...args.titles, ...args.keywords]
    .map((t) => `%${t.toLowerCase().trim()}%`)
    .filter((p) => p.length > 3);
  if (!patterns.length) return { postings30d: 0, regions: [], sampleTitles: [] };
  const { rows } = await getPool().query<{ title: string; region: string | null; workplace: string }>(
    `select title, coalesce(locations->0->>'region', remote_scope->>'kind') as region, workplace
       from job_postings
      where first_seen_at > now() - ($1 || ' days')::interval
        and (lower(title) like any($2::text[]) or lower(description_md) like any($2::text[]))
      limit 2000`,
    [String(days), patterns],
  );
  const regions = new Map<string, number>();
  for (const r of rows) {
    const key = r.workplace === "remote" ? `remote:${r.region ?? "unspecified"}` : (r.region ?? "unknown");
    regions.set(key, (regions.get(key) ?? 0) + 1);
  }
  return {
    postings30d: rows.length,
    regions: [...regions.entries()].map(([region, count]) => ({ region, count })).sort((a, b) => b.count - a.count),
    sampleTitles: [...new Set(rows.map((r) => r.title))].slice(0, 10),
  };
}

/** Per-track funnel: postings matched, shortlisted (A/B), applied, replies, interviews. */
export async function trackFunnels(): Promise<Record<string, Record<string, number>>> {
  const { rows } = await getPool().query<{ track_id: string; matched: number; shortlisted: number }>(
    `select track_id, count(*)::int as matched, count(*) filter (where tier in ('A','B'))::int as shortlisted
       from matches group by track_id`,
  );
  const out: Record<string, Record<string, number>> = {};
  for (const r of rows)
    out[r.track_id] = { matched: r.matched, shortlisted: r.shortlisted, applied: 0, replies: 0, interviews: 0 };
  // Applications/outreach tables arrive in later phases; count them when present.
  const has = await getPool().query<{ t: string | null }>("select to_regclass('public.applications')::text as t");
  if (has.rows[0]?.t) {
    const apps = await getPool().query<{ track_id: string; applied: number; replies: number; interviews: number }>(
      `select track_id,
              count(*) filter (where status in ('submitted','confirmed','responded','interviewing','offer','rejected','ghosted'))::int as applied,
              count(*) filter (where status in ('responded','interviewing','offer'))::int as replies,
              count(*) filter (where status in ('interviewing','offer'))::int as interviews
         from applications group by track_id`,
    );
    for (const r of apps.rows)
      out[r.track_id] = {
        ...(out[r.track_id] ?? { matched: 0, shortlisted: 0 }),
        applied: r.applied,
        replies: r.replies,
        interviews: r.interviews,
      };
  }
  return out;
}

async function existingTracksSummary() {
  const rows = await getDb()
    .select()
    .from(tracks)
    .where(inArray(tracks.status, ["proposed", "active", "paused"]));
  const funnels = await trackFunnels();
  return rows.map((t) => ({
    id: t.id,
    title: t.title,
    status: t.status,
    // "owner": the candidate asked for this track themselves (ADR 010).
    origin: (t.hypothesis as { origin?: string }).origin === "owner" ? "owner" : "strategist",
    search: t.search,
    funnel: funnels[t.id] ?? {},
  }));
}

export const strategistAgent = defineAgent({
  name: "strategist",
  prompt: prompt("strategist"),
  output: StrategyResult,
  limits: { maxIterations: 24, maxCostUsd: 3 },
  maxTokens: 32_000,
  stream: true,
  serverTools: ["web_search", "web_fetch"],
  tools: () => [
    tool({
      name: "market_stats",
      description:
        "Count postings in the system's database (last N days) whose title or description matches the titles/keywords. Returns total, by region, sample titles.",
      input: z.object({ titles: z.array(z.string()), keywords: z.array(z.string()), days: z.number().optional() }),
      run: (args) => marketStats(args),
    }),
    tool({
      name: "list_tracks",
      description: "Existing tracks (proposed, active, paused) with their search config and funnel numbers.",
      input: z.object({}),
      run: () => existingTracksSummary(),
    }),
  ],
  context: async () => {
    const profile = await buildMasterProfile();
    const policy = await getSetting("location_policy");
    return `${profileToContext(profile, { includeLogistics: true })}\n\n## Location policy\n${YAML.stringify(policy)}`;
  },
  task: async (input: StrategyInput) =>
    input.mode === "weekly"
      ? "Review: call list_tracks, review each active track's funnel, recommend keep/tune/retire (retire duplicates of the same role, keeping the one with the best funnel), and propose a new track only for a role no existing track covers, when it is clearly better."
      : "Initial strategy: call list_tracks, then propose 3 to 6 role hypotheses (tracks) for this candidate, none duplicating an existing track.",
});

/**
 * Turns strategist output into proposed tracks and approvals (kind=track). Unknown fact refs are dropped; a proposal
 * for a role an existing track (or an earlier proposal in the same run) already covers is skipped (ADR 008); and
 * exclusion keywords about place or work mode are removed, since the location policy handles those.
 */
export async function proposeTracks(result: StrategyResult, runId: string) {
  const known = new Set((await listFacts()).map((f) => f.ref));
  const existing = await getDb()
    .select()
    .from(tracks)
    .where(inArray(tracks.status, ["proposed", "active", "paused"]));
  const taken = existing.map((t) => ({ id: t.id, title: t.title }));
  const created: string[] = [];
  const skipped: { title: string; duplicateOf: string }[] = [];
  for (const raw of result.hypotheses) {
    const dup = taken.find((t) => sameRole(t.title, raw.title));
    if (dup) {
      skipped.push({ title: raw.title, duplicateOf: dup.title });
      continue;
    }
    const h = { ...raw, search: cleanSearch(raw.search) };
    const evidence = h.transferableEvidence.filter((r) => known.has(r));
    const hypothesis = {
      ...h,
      transferableEvidence: evidence,
      unknownRefs: h.transferableEvidence.filter((r) => !known.has(r)),
    };
    const [t] = await getDb()
      .insert(tracks)
      .values({
        title: h.title,
        family: h.family,
        seniority: h.seniority,
        status: "proposed",
        hypothesis,
        search: h.search,
        proposedByRunId: runId,
      })
      .returning();
    const a = await createApproval({
      kind: "track",
      title: `New track: ${h.title}`,
      entityRef: { kind: "track", id: t!.id },
      payload: { action: "create", trackId: t!.id, hypothesis },
      notify: {
        body: `${hypothesis.whyFit}${hypothesis.gaps.length ? `\nGaps: ${hypothesis.gaps.map((g) => g.skill).join(", ")}` : ""}`,
      },
    });
    await getDb().update(tracks).set({ approvalId: a.id }).where(eq(tracks.id, t!.id));
    created.push(t!.id);
    taken.push({ id: t!.id, title: h.title });
  }
  for (const r of result.trackReviews) {
    if (r.recommendation === "keep") continue;
    const [t] = await getDb()
      .select()
      .from(tracks)
      .where(and(eq(tracks.id, r.trackId), eq(tracks.status, "active")));
    if (!t) continue;
    await createApproval({
      kind: "track",
      title: `${r.recommendation === "retire" ? "Retire" : "Tune"} track: ${t.title}`,
      entityRef: { kind: "track", id: t.id },
      payload: {
        action: r.recommendation,
        trackId: t.id,
        reason: r.reason,
        searchChanges: cleanSearch(r.searchChanges),
      },
    });
  }
  return { created, skipped };
}

export async function runStrategist(input: StrategyInput) {
  const res = await runAgent(strategistAgent, input);
  const out =
    res.status === "succeeded" && res.output
      ? await proposeTracks(res.output, res.runId)
      : { created: [], skipped: [] };
  return { ...res, ...out };
}

registerAgent({
  name: "strategist",
  description: "A3: propose pivot tracks with evidence, gaps and search configs; weekly reviews.",
  input: StrategyInput,
  run: (input) => runStrategist(input),
});
