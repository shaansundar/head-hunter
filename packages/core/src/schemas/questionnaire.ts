import { z } from "zod";
import { LOGISTICS_KEYS } from "./facts";
import type { WidgetAnswer } from "./widgets";

/**
 * The profile questionnaire (ADR 007): resume first, the owner's LinkedIn profile read in the background, one
 * reconciliation step that prepares every question, then one question per screen. Shared by the agents (which write
 * the questions) and the dashboard (which renders them and applies most answers).
 */

export const QOption = z.object({ value: z.string(), label: z.string() });

/** A question's input. Flat on purpose (simple for the model, valid as a strict JSON schema). */
export const QWidget = z.object({
  type: z.enum(["single_select", "multi_select", "short_text", "long_text", "number", "money_range", "date", "scale"]),
  /** Choices for single_select / multi_select (2 or more). */
  options: z.array(QOption).nullable(),
  /** number: e.g. "days", "LPA". */
  unit: z.string().nullable(),
  /** money_range: e.g. "INR". */
  currency: z.string().nullable(),
  placeholder: z.string().nullable(),
});
export type QWidget = z.infer<typeof QWidget>;

export const Q_SECTIONS = [
  "links",
  "experiences",
  "skills",
  "education",
  "certifications",
  "projects",
  "publications",
  "awards",
] as const;
export const QSection = z.enum(Q_SECTIONS);
export type QSection = z.infer<typeof QSection>;

export const Q_FIELDS = [
  "title",
  "org",
  "location",
  "start",
  "end",
  "employmentType",
  "degree",
  "field",
  "institution",
  "grade",
] as const;

export const BASICS_KV: Record<
  "name" | "email" | "phone" | "location" | "headline" | "summary",
  { kind: "logistics" | "preference"; key: string }
> = {
  name: { kind: "logistics", key: "full_name" },
  email: { kind: "logistics", key: "email" },
  phone: { kind: "logistics", key: "phone" },
  location: { kind: "logistics", key: "current_location" },
  headline: { kind: "preference", key: "headline" },
  summary: { kind: "preference", key: "summary" },
};

/** What an answer settles. */
export const QTarget = z.discriminatedUnion("type", [
  /** One field of an experience or education item (dates, title, employer, degree...). */
  z.object({
    type: z.literal("field"),
    section: z.enum(["experiences", "education"]),
    index: z.number().int(),
    field: z.enum(Q_FIELDS),
  }),
  /** Whether an item belongs in the profile at all (answers "keep" / "drop"). */
  z.object({ type: z.literal("include"), section: QSection, index: z.number().int() }),
  z.object({ type: z.literal("basics"), field: z.enum(["name", "email", "phone", "location", "headline", "summary"]) }),
  z.object({ type: z.literal("logistics"), key: z.enum(LOGISTICS_KEYS) }),
  z.object({ type: z.literal("preference"), key: z.string() }),
]);
export type QTarget = z.infer<typeof QTarget>;

export const QKind = z.enum(["conflict", "gap", "logistics", "preference", "followup"]);
export type QKind = z.infer<typeof QKind>;

export const PreparedQuestion = z.object({
  id: z.string(),
  kind: QKind,
  question: z.string(),
  why: z.string().nullable(),
  /** What each source says, shown side by side for conflicts. */
  sources: z.object({ resume: z.string().nullable(), linkedin: z.string().nullable() }).nullable(),
  widget: QWidget,
  target: QTarget,
});
export type PreparedQuestion = z.infer<typeof PreparedQuestion>;

export interface QuestionnaireQuestion extends PreparedQuestion {
  status: "open" | "answered" | "skipped";
  answer: WidgetAnswer | null;
  answeredAt: string | null;
  /** An "explain" answer the worker is interpreting (it may add a follow-up right after this question). */
  followUp: "none" | "pending" | "done";
  parentId: string | null;
}

export type StepStatus = "pending" | "running" | "done" | "skipped" | "failed";

export interface QuestionnaireState {
  phase: "resume" | "preparing" | "asking" | "saving" | "done";
  linkedin: { status: StepStatus; reason: string | null; importId: string | null; profileUrl: string | null };
  resume: { status: StepStatus; importId: string | null; filename: string | null; error: string | null };
  analysis: { status: StepStatus; error: string | null; runId: string | null; startedAt: string | null };
  /** The merged profile from the reconciliation (items carry `src`); held items are written at the end. */
  merged: Record<string, unknown> | null;
  /** "section:index" items with a question about them: written when the questionnaire is finished. */
  held: string[];
  /** keep / drop decisions and fields settled by answers, keyed "section:index". */
  decisions: Record<string, "keep" | "drop" | "unconfirmed">;
  questions: QuestionnaireQuestion[];
  notes: string[];
  startedAt: string;
  finishedAt: string | null;
}

export const QUESTION_KIND_ORDER: QKind[] = ["conflict", "gap", "followup", "logistics", "preference"];

export function emptyQuestionnaireState(now = new Date()): QuestionnaireState {
  return {
    phase: "resume",
    linkedin: { status: "pending", reason: null, importId: null, profileUrl: null },
    resume: { status: "pending", importId: null, filename: null, error: null },
    analysis: { status: "pending", error: null, runId: null, startedAt: null },
    merged: null,
    held: [],
    decisions: {},
    questions: [],
    notes: [],
    startedAt: now.toISOString(),
    finishedAt: null,
  };
}

/** The next question to show: the first open one in list order (a follow-up sits right after its parent). */
export function nextOpenQuestion(s: QuestionnaireState): QuestionnaireQuestion | null {
  return s.questions.find((q) => q.status === "open") ?? null;
}

/** Whether the worker is still interpreting an answer. */
export function interpreting(s: QuestionnaireState): boolean {
  return s.questions.some((q) => q.followUp === "pending");
}

export const itemKey = (section: string, index: number) => `${section}:${index}`;

const MONTHS: Record<string, string> = {
  jan: "01",
  feb: "02",
  mar: "03",
  apr: "04",
  may: "05",
  jun: "06",
  jul: "07",
  aug: "08",
  sep: "09",
  oct: "10",
  nov: "11",
  dec: "12",
};

/** Normalizes model or human date strings to YYYY-MM / YYYY, or null ("present" and unknown shapes). */
export function normalizeYm(s: string | null | undefined): string | null {
  if (!s) return null;
  const t = s.trim().toLowerCase();
  if (/^(present|current|now|ongoing|today)$/.test(t)) return null;
  let m = t.match(/^(\d{4})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2]!.padStart(2, "0")}`;
  m = t.match(/^(\d{1,2})[/.](\d{4})$/);
  if (m) return `${m[2]}-${m[1]!.padStart(2, "0")}`;
  m = t.match(/^([a-z]{3,9})\.?\s+(\d{4})$/);
  if (m && MONTHS[m[1]!.slice(0, 3)]) return `${m[2]}-${MONTHS[m[1]!.slice(0, 3)]}`;
  m = t.match(/^(\d{4})$/);
  if (m) return m[1]!;
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Answer values as stored in facts

/** A single amount of money, e.g. a current CTC. Amounts are in whole currency units (rupees, dollars) per year. */
export interface MoneyAmount {
  amount: number;
  currency: string;
}

/** A money range, e.g. an expected CTC. */
export interface MoneyRange {
  min: number | null;
  max: number | null;
  currency: string;
}

const UNIT_FACTORS: [RegExp, number][] = [
  [/^(lpa|lakhs?|l)\b/i, 100_000],
  [/^(cr|crores?)\b/i, 10_000_000],
  [/^(k|thousands?)\b/i, 1_000],
];

/** Whole currency units for a number entered in a widget's unit ("LPA" → ×100,000). */
export function toWholeUnits(n: number, unit: string | null | undefined): number {
  const f = UNIT_FACTORS.find(([re]) => re.test((unit ?? "").trim()))?.[1] ?? 1;
  return Math.round(n * f);
}

/** The option label for a select value (unchanged when it isn't one of the options). */
function labelOf(widget: Pick<QWidget, "options">, v: unknown): unknown {
  if (typeof v !== "string") return v;
  return widget.options?.find((o) => o.value === v)?.label ?? v;
}

/**
 * The value a widget answer is stored as (ADR 007): selects store their option labels, which every agent and
 * application form can read without the code list; a number with a currency becomes a `MoneyAmount` in whole units.
 */
export function storedValue(widget: QWidget, value: unknown): unknown {
  if (widget.type === "single_select") return labelOf(widget, value);
  if (widget.type === "multi_select") return Array.isArray(value) ? value.map((v) => labelOf(widget, v)) : value;
  if (widget.type === "number" && widget.currency && typeof value === "number")
    return { amount: toWholeUnits(value, widget.unit), currency: widget.currency } satisfies MoneyAmount;
  return value;
}

const group = (n: number, currency: string) =>
  n.toLocaleString(currency.toUpperCase() === "INR" ? "en-IN" : "en-US", { maximumFractionDigits: 0 });

export function isMoneyAmount(v: unknown): v is MoneyAmount {
  return !!v && typeof v === "object" && typeof (v as MoneyAmount).amount === "number" && "currency" in v;
}

export function isMoneyRange(v: unknown): v is MoneyRange {
  return !!v && typeof v === "object" && ("min" in v || "max" in v) && "currency" in v;
}

/** "INR 30,00,000 a year", "USD 96,000–120,000 a year"; other values as plain text. */
export function formatMoney(v: unknown): string {
  if (isMoneyAmount(v)) return `${v.currency} ${group(v.amount, v.currency)} a year`;
  if (isMoneyRange(v)) {
    const lo = v.min === null ? null : group(v.min, v.currency);
    const hi = v.max === null ? null : group(v.max, v.currency);
    const span = lo && hi ? `${lo}–${hi}` : lo ? `${lo} or more` : `up to ${hi}`;
    return `${v.currency} ${span} a year`;
  }
  return typeof v === "string" ? v : JSON.stringify(v);
}

/** A number for a numeric form field: the amount, or a range's lower end. */
export function moneyNumber(v: unknown): number | null {
  if (typeof v === "number") return v;
  if (isMoneyAmount(v)) return v.amount;
  if (isMoneyRange(v)) return v.min ?? v.max;
  return null;
}
