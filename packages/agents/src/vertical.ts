import {
  answerText,
  cleanSearch,
  OVERLAP_QID,
  overlapQuestion,
  planQuestions,
  type RoleHypothesis,
  sameRole,
  sanitizeVerticalQuestions,
  searchAdditions,
  type TrackSearch,
  VerticalDraft,
  type VerticalOverlap,
  VerticalPlan,
  type VerticalState,
  verticalDecision,
  widenSearch,
} from "@hh/core";
import {
  buildMasterProfile,
  enqueue,
  eq,
  getDb,
  getSetting,
  getVertical,
  inArray,
  listFacts,
  mutateVertical,
  profileToContext,
  publish,
  recordEvent,
  setVerticalStatus,
  tracks,
} from "@hh/db";
import { defineAgent, runAgent, tool } from "@hh/llm";
import { matchKnownPostings } from "@hh/sources";
import YAML from "yaml";
import { z } from "zod";
import { activateTrack } from "./approvals";
import { prompt } from "./prompts";
import { marketStats } from "./strategist";

/**
 * A new vertical on the owner's request (ADR 010), worker side. The dashboard records answers and edits (`@hh/db`
 * repos/vertical); here: the plan (findings and questions), the draft (one or two follow-ups at most once, then the
 * track or the additions to an existing one), and the activation that starts hunting at once.
 */

interface VInput {
  conversationId: string;
}

async function liveTracks() {
  return getDb()
    .select()
    .from(tracks)
    .where(inArray(tracks.status, ["proposed", "active", "paused"]));
}

const tracksBlock = (rows: Awaited<ReturnType<typeof liveTracks>>) =>
  rows.length
    ? rows
        .map((t) =>
          JSON.stringify({
            id: t.id,
            title: t.title,
            status: t.status,
            seniority: t.seniority,
            titles: t.search.titles,
            keywords: t.search.keywords,
          }),
        )
        .join("\n")
    : "(none yet)";

const tools = () => [
  tool({
    name: "market_stats",
    description:
      "Count postings in the system's database (last N days) whose title or description matches the titles/keywords. Returns total, by region, sample titles.",
    input: z.object({ titles: z.array(z.string()), keywords: z.array(z.string()), days: z.number().optional() }),
    run: (args) => marketStats(args),
  }),
];

const context = async () => {
  const profile = await buildMasterProfile();
  const policy = await getSetting("location_policy");
  return `${profileToContext(profile, { includeLogistics: true })}\n\n## Location policy\n${YAML.stringify(policy)}`;
};

async function stateOf(id: string): Promise<VerticalState> {
  const v = await getVertical(id);
  if (!v) throw new Error(`vertical ${id} not found`);
  return v.state;
}

export const verticalPlanAgent = defineAgent<VInput, VerticalPlan>({
  name: "vertical_planner",
  prompt: prompt("vertical"),
  output: VerticalPlan,
  limits: { maxIterations: 16, maxCostUsd: 2 },
  maxTokens: 16_000,
  stream: true,
  serverTools: ["web_search", "web_fetch"],
  tools,
  context,
  task: async ({ conversationId }) => {
    const s = await stateOf(conversationId);
    return [
      "<mode>plan</mode>",
      `<request>\n${s.request}\n</request>`,
      `<existing_tracks>\n${tracksBlock(await liveTracks())}\n</existing_tracks>`,
      "Check the request against the candidate's facts, their tracks and the market, then submit the plan.",
    ].join("\n\n");
  },
});

/** What the drafter is asked to produce, from the owner's choices so far. */
export function draftInstructions(s: VerticalState, overlapTrack: { title: string; search: TrackSearch } | null) {
  const d = verticalDecision(s);
  const lines: string[] = [];
  if (d.mode === "widen" && overlapTrack)
    lines.push(
      `Widen the existing track "${overlapTrack.title}": give \`widen\` (only the additions to its current search) and \`track\` null.`,
      `<current_search>${JSON.stringify(overlapTrack.search)}</current_search>`,
    );
  else if (d.mode === "model" && overlapTrack)
    lines.push(
      `The candidate explained their choice about the overlapping track "${overlapTrack.title}" in their own words: give \`track\` for a separate track or \`widen\` (only the additions) to fold it in, as they said.`,
      `<current_search>${JSON.stringify(overlapTrack.search)}</current_search>`,
    );
  else lines.push("Draft a new track: give `track` and `widen` null.");
  lines.push(
    s.followUpsAsked
      ? "Follow-ups are not allowed now: `followUps` must be empty."
      : "Follow-ups are allowed: ask 1 or 2 only if an answer leaves something material unclear; otherwise draft.",
  );
  return lines.join("\n");
}

export const verticalDraftAgent = defineAgent<VInput, VerticalDraft>({
  name: "vertical_planner",
  prompt: prompt("vertical"),
  output: VerticalDraft,
  limits: { maxIterations: 12, maxCostUsd: 2 },
  maxTokens: 16_000,
  stream: true,
  serverTools: ["web_search", "web_fetch"],
  tools,
  context,
  task: async ({ conversationId }) => {
    const s = await stateOf(conversationId);
    const overlap = s.findings?.overlap ?? null;
    const [ov] = overlap ? await getDb().select().from(tracks).where(eq(tracks.id, overlap.trackId)).limit(1) : [];
    const qa = s.questions.map((q) => `- ${q.question}\n  Answer: ${answerText(q)}`).join("\n");
    return [
      "<mode>draft</mode>",
      `<request>\n${s.request}\n</request>`,
      `<plan_findings>\n${JSON.stringify(s.findings)}\n</plan_findings>`,
      `<answers>\n${qa || "(no questions were asked)"}\n</answers>`,
      `<task>\n${draftInstructions(s, ov ? { title: ov.title, search: ov.search } : null)}\n</task>`,
    ].join("\n\n");
  },
});

const failStep = (id: string, step: "plan" | "draft", error: string) =>
  mutateVertical(id, (st) => {
    st[step] = { ...st[step], status: "failed", error };
  });

/**
 * `vertical.plan`: the findings (understood, overlap, fit, market) and the questions: the overlap choice and the
 * weak-fit check come from code, so they are always asked when they apply. With nothing to ask, it drafts at once.
 */
export async function planVertical(conversationId: string) {
  const s = await stateOf(conversationId);
  if (s.phase !== "thinking" || s.plan.status !== "running") return { skipped: `phase ${s.phase}` };
  const res = await runAgent(
    verticalPlanAgent,
    { conversationId },
    { entityRef: { kind: "conversation", id: conversationId } },
  );
  if (res.status !== "succeeded" || !res.output) {
    if (res.retryable) throw new Error(res.error ?? "retryable");
    await failStep(conversationId, "plan", res.error ?? `the planner ${res.status}`);
    return { failed: res.error ?? res.status };
  }
  const plan = res.output;
  const live = await liveTracks();
  const t = plan.overlap ? live.find((x) => x.id === plan.overlap!.trackId) : undefined;
  const overlap: VerticalOverlap | null = t
    ? { trackId: t.id, title: t.title, status: t.status, reason: plan.overlap!.reason }
    : null;
  const known = new Set((await listFacts()).map((f) => f.ref));
  const fit = { ...plan.fit, summary: dropUnknownRefs(plan.fit.summary, known) };
  const questions = planQuestions({ questions: plan.questions, fit }, overlap);
  const next = await mutateVertical(conversationId, (st) => {
    st.findings = { understood: plan.understood, overlap, fit, market: plan.market, notes: plan.notes };
    st.questions = questions;
    st.plan = { ...st.plan, status: "done", error: null, runId: res.runId };
    if (questions.length) st.phase = "asking";
    else {
      st.phase = "drafting";
      st.draft = { status: "running", error: null, runId: null, startedAt: new Date().toISOString() };
    }
  });
  if (next.phase === "drafting")
    await enqueue("vertical.draft", { conversationId }, { singletonKey: `v-draft:${conversationId}:${Date.now()}` });
  return { questions: questions.length, overlap: overlap?.title ?? null, fit: fit.level };
}

/** "[f_x]" citations whose fact doesn't exist are removed from display text. */
function dropUnknownRefs(text: string, known: Set<string>) {
  return text.replace(/\s*\[(f_[a-z0-9]+)\]/gi, (m, ref: string) => (known.has(ref) ? m : ""));
}

/** Unknown fact refs are dropped from the evidence (kept aside, as the Strategist does) and place words from exclusions. */
export function cleanHypothesis(h: RoleHypothesis, known: Set<string>): RoleHypothesis & { unknownRefs: string[] } {
  return {
    ...h,
    whyFit: dropUnknownRefs(h.whyFit, known),
    search: cleanSearch(h.search),
    transferableEvidence: h.transferableEvidence.filter((r) => known.has(r)),
    unknownRefs: h.transferableEvidence.filter((r) => !known.has(r)),
  };
}

/**
 * `vertical.draft`: follow-ups (once), or the result to review: a new track, or the additions to the overlapping
 * one. A drafted track that duplicates an existing one, with no overlap question asked yet, brings that question in
 * first, so the owner always chooses (ADR 010).
 */
export async function draftVertical(conversationId: string) {
  const s = await stateOf(conversationId);
  if (s.phase !== "drafting" || s.draft.status !== "running") return { skipped: `phase ${s.phase}` };
  const res = await runAgent(
    verticalDraftAgent,
    { conversationId },
    { entityRef: { kind: "conversation", id: conversationId } },
  );
  if (res.status !== "succeeded" || !res.output) {
    if (res.retryable) throw new Error(res.error ?? "retryable");
    await failStep(conversationId, "draft", res.error ?? `the drafter ${res.status}`);
    return { failed: res.error ?? res.status };
  }
  const out = res.output;
  const decision = verticalDecision(s);
  const done = (fn: (st: VerticalState) => void) =>
    mutateVertical(conversationId, (st) => {
      if (st.phase !== "drafting") return; // changed meanwhile (an answer was reopened)
      st.draft = { ...st.draft, status: "done", error: null, runId: res.runId };
      fn(st);
    });

  if (out.followUps.length && !s.followUpsAsked) {
    const more = sanitizeVerticalQuestions(
      out.followUps,
      "followup",
      s.questions.map((q) => q.id),
    );
    if (more.length) {
      await done((st) => {
        st.questions.push(...more);
        st.followUpsAsked = true;
        st.phase = "asking";
      });
      return { followUps: more.length };
    }
  }

  const live = await liveTracks();
  const overlapId = s.findings?.overlap?.trackId ?? null;
  const ov = overlapId ? live.find((t) => t.id === overlapId) : undefined;
  // Widening when the owner chose it (or explained it and the drafter read it so); a drafted track's search stands in
  // for missing additions.
  const wantWiden = !!ov && (decision.mode === "widen" || (decision.mode === "model" && !out.track && !!out.widen));
  const proposal = out.widen ?? out.track?.search ?? null;
  if (wantWiden && ov && proposal) {
    const added = cleanSearch(searchAdditions(ov.search, proposal));
    await done((st) => {
      st.result = { kind: "widen", trackId: ov.id, title: ov.title, before: ov.search, added, summary: out.summary };
      st.phase = "review";
    });
    return { widen: ov.title };
  }
  if (!out.track) {
    await failStep(conversationId, "draft", "The draft came back without a track: try again");
    return { failed: "no track" };
  }
  const hypothesis = cleanHypothesis(out.track, new Set((await listFacts()).map((f) => f.ref)));
  const asked = s.questions.some((q) => q.id === OVERLAP_QID);
  const dup = asked ? undefined : live.find((t) => sameRole(t.title, hypothesis.title));
  if (dup) {
    const q = overlapQuestion({
      trackId: dup.id,
      title: dup.title,
      status: dup.status,
      reason: `“${hypothesis.title}” is close to this track's role`,
    });
    await done((st) => {
      st.findings = st.findings
        ? { ...st.findings, overlap: { trackId: dup.id, title: dup.title, status: dup.status, reason: q.why ?? "" } }
        : st.findings;
      st.questions.unshift(q);
      st.phase = "asking";
    });
    return { overlapAsked: dup.title };
  }
  await done((st) => {
    st.result = { kind: "create", hypothesis, summary: out.summary, trackId: null };
    st.phase = "review";
  });
  return { track: hypothesis.title };
}

/**
 * `vertical.finish`: creates the track the owner confirmed and makes it active with its own master resume (or widens
 * the existing track's search), matches the open postings already found, and starts hunting now: a source sync and
 * sweep, and scoring for what matched. Safe to retry: a track already created for this vertical is reused.
 */
export async function finishVertical(conversationId: string) {
  const s = await stateOf(conversationId);
  if (s.phase === "done" && s.outcome) return { already: s.outcome };
  if (s.phase !== "saving" || !s.result) return { skipped: `phase ${s.phase}` };
  const r = s.result;
  let trackId: string;
  let title: string;
  let action: "created" | "widened";
  if (r.kind === "create") {
    const h = r.hypothesis;
    title = h.title;
    action = "created";
    if (r.trackId) trackId = r.trackId;
    else {
      const [t] = await getDb()
        .insert(tracks)
        .values({
          title: h.title,
          family: h.family,
          seniority: h.seniority,
          status: "proposed",
          hypothesis: { ...h, origin: "owner", request: s.request, conversationId },
          search: h.search,
          proposedByRunId: s.draft.runId,
        })
        .returning();
      trackId = t!.id;
      await mutateVertical(conversationId, (st) => {
        if (st.result?.kind === "create") st.result.trackId = trackId;
      });
    }
    await activateTrack(trackId, { data: { via: "vertical", conversationId } });
  } else {
    const [t] = await getDb().select().from(tracks).where(eq(tracks.id, r.trackId)).limit(1);
    if (!t) throw new Error(`track ${r.trackId} not found`);
    trackId = t.id;
    title = t.title;
    action = "widened";
    const search = widenSearch(t.search, r.added);
    await getDb().update(tracks).set({ search }).where(eq(tracks.id, t.id));
    await recordEvent({
      entity: { kind: "track", id: t.id },
      type: "search_tuned",
      data: { search, added: r.added, via: "vertical", conversationId },
    });
    await publish({ type: "track.changed", id: t.id });
  }
  const [now] = await getDb().select({ status: tracks.status }).from(tracks).where(eq(tracks.id, trackId)).limit(1);
  const trackStatus = now?.status ?? "active";
  const matched = await matchKnownPostings(trackId);
  // Fresh searches for it now (LinkedIn in working hours), and scoring for what already matched.
  await enqueue("sources.schedule", {}, { singletonKey: `v-sources:${conversationId}` });
  if (matched) await enqueue("scoring.batch.submit", {}, { singletonKey: `v-score:${conversationId}` });
  await mutateVertical(conversationId, (st) => {
    st.outcome = { trackId, title, action, matched, trackStatus };
    st.phase = "done";
    st.finishedAt = new Date().toISOString();
  });
  await setVerticalStatus(conversationId, "done");
  return { trackId, action, matched };
}
