import { z } from "zod";
import { formatMoney, QWidget, type StepStatus, storedValue } from "./questionnaire";
import { RoleHypothesis, TrackSearch } from "./tracks";
import type { WidgetAnswer } from "./widgets";

/**
 * A new vertical on request (ADR 010): the owner describes a role in their own words, the Vertical Planner (A15)
 * checks the market, their profile and their tracks and prepares a few questions, a draft call may ask one or two
 * follow-ups, and the owner confirms a drafted track (or a wider search for an existing one) that starts hunting at
 * once. Shared by the agents (which write the questions and the draft) and the dashboard (which renders them).
 */

/** A question the model writes. Flat on purpose (valid as a strict JSON schema). */
export const VerticalQuestionSpec = z.object({
  id: z.string(),
  question: z.string(),
  why: z.string().nullable(),
  widget: QWidget,
});
export type VerticalQuestionSpec = z.infer<typeof VerticalQuestionSpec>;

export const VerticalFit = z.object({
  level: z.enum(["strong", "partial", "weak"]),
  /** One or two sentences citing the candidate's facts by ref, e.g. "[f_ab12cd]". */
  summary: z.string(),
  gaps: z.array(z.object({ skill: z.string(), severity: z.enum(["minor", "major"]), mitigation: z.string() })),
});
export type VerticalFit = z.infer<typeof VerticalFit>;

/** `plan` mode: what the planner understood and the questions it wants answered. */
export const VerticalPlan = z.object({
  understood: z.string(),
  /** An existing track that already covers (most of) this role, by id. */
  overlap: z.object({ trackId: z.string(), reason: z.string() }).nullable(),
  fit: VerticalFit,
  market: z.string(),
  questions: z.array(VerticalQuestionSpec),
  notes: z.array(z.string()),
});
export type VerticalPlan = z.infer<typeof VerticalPlan>;

/** `draft` mode: follow-ups (first draft only), or the track to create, or the additions to an existing track. */
export const VerticalDraft = z.object({
  followUps: z.array(VerticalQuestionSpec),
  track: RoleHypothesis.nullable(),
  widen: TrackSearch.nullable(),
  summary: z.string(),
});
export type VerticalDraft = z.infer<typeof VerticalDraft>;

export type VerticalQKind = "overlap" | "fit" | "clarify" | "followup";

export interface VerticalQuestion extends VerticalQuestionSpec {
  kind: VerticalQKind;
  status: "open" | "answered" | "skipped";
  answer: WidgetAnswer | null;
  answeredAt: string | null;
}

export interface VerticalStep {
  status: StepStatus;
  error: string | null;
  runId: string | null;
  startedAt: string | null;
}

export interface VerticalOverlap {
  trackId: string;
  title: string;
  status: string;
  reason: string;
}

export type VerticalResult =
  | {
      kind: "create";
      hypothesis: RoleHypothesis & { unknownRefs?: string[] };
      summary: string;
      /** Set once the track row exists (a retried finish reuses it). */
      trackId: string | null;
    }
  | {
      kind: "widen";
      trackId: string;
      title: string;
      before: TrackSearch;
      /** Only what's new: titles, keywords, exclusions and seniority terms the track doesn't have yet. */
      added: TrackSearch;
      summary: string;
    };

export interface VerticalState {
  phase: "thinking" | "asking" | "drafting" | "review" | "saving" | "done" | "stopped";
  /** What the owner typed. */
  request: string;
  plan: VerticalStep;
  findings: {
    understood: string;
    overlap: VerticalOverlap | null;
    fit: VerticalFit;
    market: string;
    notes: string[];
  } | null;
  questions: VerticalQuestion[];
  /** The first draft may ask follow-ups; the next one must draft. */
  followUpsAsked: boolean;
  draft: VerticalStep;
  result: VerticalResult | null;
  outcome: {
    trackId: string;
    title: string;
    action: "created" | "widened";
    /** Open postings already found that now match it (scored right away). */
    matched: number;
    /** A widened track may be paused or still proposed: it searches only once active. */
    trackStatus: string;
  } | null;
  startedAt: string;
  finishedAt: string | null;
}

const idle = (): VerticalStep => ({ status: "pending", error: null, runId: null, startedAt: null });

export function emptyVerticalState(request: string, now = new Date()): VerticalState {
  return {
    phase: "thinking",
    request,
    plan: { ...idle(), status: "running", startedAt: now.toISOString() },
    findings: null,
    questions: [],
    followUpsAsked: false,
    draft: idle(),
    result: null,
    outcome: null,
    startedAt: now.toISOString(),
    finishedAt: null,
  };
}

const W = (p: Partial<QWidget> & Pick<QWidget, "type">): QWidget => ({
  options: null,
  unit: null,
  currency: null,
  placeholder: null,
  ...p,
});

export const OVERLAP_QID = "overlap";
export const FIT_QID = "fit";

/** Fact refs as the model cites them, dropped for plain-text display. */
export const stripRefs = (s: string) =>
  s
    .replace(/\s*\[f_[a-z0-9]+(?:\s*,\s*f_[a-z0-9]+)*\]/gi, "")
    .replace(/\s+([.,;:])/g, "$1")
    .trim();

/** Asked first when an existing track already covers the role: widen it, or start a separate one. */
export function overlapQuestion(o: VerticalOverlap): VerticalQuestion {
  return {
    id: OVERLAP_QID,
    kind: "overlap",
    question: `You already have a track for “${o.title}”. Widen it to cover this, or start a separate track?`,
    why: o.reason,
    widget: W({
      type: "single_select",
      options: [
        { value: "widen", label: `Widen “${o.title}”` },
        { value: "separate", label: "Start a separate track" },
      ],
    }),
    status: "open",
    answer: null,
    answeredAt: null,
  };
}

/** Asked when the profile barely supports the role: the honest take, then the owner decides. */
export function fitQuestion(fit: VerticalFit): VerticalQuestion {
  const gaps = fit.gaps
    .filter((g) => g.severity === "major")
    .concat(fit.gaps.filter((g) => g.severity === "minor"))
    .slice(0, 4)
    .map((g) => g.skill);
  return {
    id: FIT_QID,
    kind: "fit",
    question: "Your profile is a weak fit for this role today. Hunt for it anyway?",
    why: `${stripRefs(fit.summary)}${gaps.length ? ` Main gaps: ${gaps.join(", ")}.` : ""}`,
    widget: W({
      type: "single_select",
      options: [
        { value: "continue", label: "Yes, hunt for it anyway" },
        { value: "stop", label: "No, stop here" },
      ],
    }),
    status: "open",
    answer: null,
    answeredAt: null,
  };
}

const MAX_CLARIFY = 6;
const MAX_FOLLOWUPS = 2;

/** Fixes widgets the dashboard can't render and makes ids unique (and distinct from the fixed questions). */
export function sanitizeVerticalQuestions(
  specs: VerticalQuestionSpec[],
  kind: "clarify" | "followup",
  taken: Iterable<string> = [],
): VerticalQuestion[] {
  const ids = new Set<string>([OVERLAP_QID, FIT_QID, ...taken]);
  const out: VerticalQuestion[] = [];
  for (const q of specs) {
    if (!q.question?.trim()) continue;
    const w = { ...q.widget };
    if ((w.type === "single_select" || w.type === "multi_select") && (w.options?.length ?? 0) < 2)
      Object.assign(w, { type: "short_text", options: null });
    const prefix = kind === "followup" ? "more-" : "";
    let id = `${prefix}${(q.id || "q").replace(/[^a-z0-9_-]+/gi, "-").slice(0, 40)}`;
    while (ids.has(id)) id = `${id}-${ids.size}`;
    ids.add(id);
    out.push({ ...q, id, widget: w, kind, status: "open", answer: null, answeredAt: null });
  }
  return out.slice(0, kind === "followup" ? MAX_FOLLOWUPS : MAX_CLARIFY);
}

/** The plan's questions in asking order: the overlap choice, the weak-fit check, then the clarifying questions. */
export function planQuestions(
  plan: Pick<VerticalPlan, "questions" | "fit">,
  overlap: VerticalOverlap | null,
): VerticalQuestion[] {
  return [
    ...(overlap ? [overlapQuestion(overlap)] : []),
    ...(plan.fit.level === "weak" ? [fitQuestion(plan.fit)] : []),
    ...sanitizeVerticalQuestions(plan.questions, "clarify"),
  ];
}

const chosen = (q: VerticalQuestion) => (q.answer?.kind === "value" ? q.answer.value : undefined);

/**
 * What the owner chose so far. `stop`: they don't want to hunt for it. `mode`: create a track, widen the overlapping
 * one, or let the drafter read their explanation (they answered the overlap question in their own words).
 */
export function verticalDecision(s: Pick<VerticalState, "questions" | "findings">): {
  stop: boolean;
  mode: "create" | "widen" | "model";
  trackId: string | null;
} {
  const fit = s.questions.find((q) => q.id === FIT_QID);
  const stop = chosen(fit ?? ({} as VerticalQuestion)) === "stop";
  const ov = s.questions.find((q) => q.id === OVERLAP_QID);
  const trackId = s.findings?.overlap?.trackId ?? null;
  if (!ov || !trackId) return { stop, mode: "create", trackId: null };
  if (ov.answer?.kind === "explain") return { stop, mode: "model", trackId };
  return { stop, mode: chosen(ov) === "widen" ? "widen" : "create", trackId };
}

/** An answer as plain text for the drafter (and the review): option labels, money, or the owner's own words. */
export function answerText(q: Pick<VerticalQuestion, "widget" | "answer" | "status">): string {
  const a = q.answer;
  if (!a || q.status === "open") return "(not answered)";
  if (a.kind === "skip") return "(skipped)";
  if (a.kind === "explain") return a.text;
  const v = storedValue(q.widget, a.value);
  if (Array.isArray(v)) return v.join(", ");
  if (v && typeof v === "object") return formatMoney(v);
  return String(v);
}

export function nextOpenVerticalQuestion(s: Pick<VerticalState, "questions">): VerticalQuestion | null {
  return s.questions.find((q) => q.status === "open") ?? null;
}

// ---------------------------------------------------------------------------------------------------------------
// Search lists

const norm = (x: string) => x.trim().toLowerCase().replace(/\s+/g, " ");

function union(a: string[], b: string[]): string[] {
  const seen = new Set(a.map(norm));
  const out = [...a];
  for (const x of b) {
    const k = norm(x);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(x.trim());
  }
  return out;
}

const KEYS = ["titles", "keywords", "exclude", "seniorityTerms"] as const;

/** What `next` adds to `before`, list by list (case and spacing ignored). */
export function searchAdditions(before: TrackSearch, next: TrackSearch): TrackSearch {
  return Object.fromEntries(
    KEYS.map((k) => {
      const have = new Set((before[k] ?? []).map(norm));
      const seen = new Set<string>();
      return [
        k,
        (next[k] ?? [])
          .map((x) => x.trim())
          .filter((x) => {
            const n = norm(x);
            if (!n || have.has(n) || seen.has(n)) return false;
            seen.add(n);
            return true;
          }),
      ];
    }),
  ) as TrackSearch;
}

/**
 * A widened search: the track's lists plus the additions. New titles go first, because the LinkedIn search uses a
 * track's first three titles; an addition that is already an exclusion stays excluded.
 */
export function widenSearch(before: TrackSearch, added: TrackSearch): TrackSearch {
  const excluded = new Set((before.exclude ?? []).map(norm));
  const fresh = (xs: string[]) => xs.filter((x) => !excluded.has(norm(x)));
  return {
    titles: union(fresh(added.titles), before.titles),
    keywords: union(before.keywords, fresh(added.keywords)),
    exclude: union(before.exclude, added.exclude),
    seniorityTerms: union(before.seniorityTerms, added.seniorityTerms),
  };
}

export const emptySearch = (): TrackSearch => ({ titles: [], keywords: [], exclude: [], seniorityTerms: [] });

// ---------------------------------------------------------------------------------------------------------------
// What the planner is doing (the wait screens show it)

const hostOf = (u: unknown) => {
  try {
    return new URL(String(u)).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
};

function describeToolUse(name: string, input: Record<string, unknown> | undefined): string | null {
  const n = name.replace(/^mcp__hh__/, "");
  if (n === "WebSearch" || n === "web_search")
    return input?.query ? `Searching the web for “${String(input.query).slice(0, 90)}”` : "Searching the web";
  if (n === "WebFetch" || n === "web_fetch") {
    const h = hostOf(input?.url);
    return h ? `Reading ${h}` : "Reading a page";
  }
  if (n === "market_stats") {
    const titles = Array.isArray(input?.titles) ? (input.titles as string[]).slice(0, 3) : [];
    return titles.length ? `Counting jobs already found for ${titles.join(", ")}` : "Counting jobs already found";
  }
  return null;
}

/**
 * One line for an agent step (`agent_steps`): the web searches and pages it reads, the job counts it checks. Null for
 * steps with nothing to show. Works for both providers: Claude Code logs tool uses inside its `llm_call` steps
 * (WebSearch, mcp__hh__market_stats), the API provider as `tool_call` steps and server tool uses.
 */
export function describeAgentStep(step: { type: string; name: string | null; data: unknown }): string[] {
  const d = (step.data ?? {}) as Record<string, unknown>;
  if (step.type === "llm_call" && Array.isArray(d.content))
    return (d.content as { type?: string; name?: string; input?: Record<string, unknown> }[])
      .filter((b) => (b.type === "tool_use" || b.type === "server_tool_use") && b.name)
      .map((b) => describeToolUse(b.name!, b.input))
      .filter((x): x is string => !!x);
  if (step.type === "tool_result" && step.name?.replace(/^mcp__hh__/, "") === "market_stats") {
    const n = (d.output as { postings30d?: number } | undefined)?.postings30d;
    if (typeof n === "number") return [n === 1 ? "Found 1 matching job so far" : `Found ${n} matching jobs so far`];
  }
  return [];
}

/** The activity lines for a run's steps, oldest first, without repeats in a row. */
export function describeAgentSteps(steps: { type: string; name: string | null; data: unknown }[]): string[] {
  const out: string[] = [];
  for (const s of steps) for (const line of describeAgentStep(s)) if (out.at(-1) !== line) out.push(line);
  return out;
}
