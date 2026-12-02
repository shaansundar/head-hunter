import {
  type Answer,
  type FormQuestion,
  formatMoney,
  isMoneyAmount,
  isMoneyRange,
  moneyNumber,
  type Widget,
} from "@hh/core";
import {
  buildMasterProfile,
  findAnswer,
  keyValueMap,
  listFacts,
  markAnswerUsed,
  openHumanTask,
  profileToContext,
} from "@hh/db";
import { extract } from "@hh/llm";
import { z } from "zod";
import type { ExtraText } from "./audit-rules";
import { prompt } from "./prompts";
import { styleContext } from "./style";

export const CONFIDENCE_MIN = 0.7;
/** Legal attestations: never answered by generation alone (the user answers once; the question bank remembers). */
export const LEGAL =
  /sponsor|authori[sz]ed to work|work permit|visa|non-?compete|employment agreement|restrictive covenant|criminal|convicted|background check|security clearance|government official|export control|citizenship/i;

const DECLINE = /decline|don.?t wish|do not wish|prefer not|not to (say|disclose|answer)|choose not/i;

export const DraftAnswers = z.object({
  answers: z.array(
    z.object({
      key: z.string(),
      value: z.string().nullable().describe("Text, number, date, 'Yes'/'No', or the exact option label for a select"),
      values: z.array(z.string()).nullable().describe("Option labels for a multi-select"),
      factRefs: z.array(z.string()),
      confidence: z.number(),
      note: z.string().nullable(),
    }),
  ),
});

function pickOption(
  q: FormQuestion,
  wanted: string | boolean | null | undefined,
): { value: string; label: string } | null {
  if (!q.options?.length || wanted === null || wanted === undefined) return null;
  const opts = q.options;
  if (typeof wanted === "boolean")
    return opts.find((o) => (wanted ? /^(yes|true)\b/i : /^(no|false)\b/i).test(o.label.trim())) ?? null;
  const w = wanted.trim().toLowerCase();
  if (DECLINE.test(w)) return opts.find((o) => DECLINE.test(o.label)) ?? null;
  return (
    opts.find((o) => o.label.trim().toLowerCase() === w) ??
    opts.find((o) => o.value.toLowerCase() === w) ??
    opts.find((o) => o.label.toLowerCase().startsWith(w)) ??
    opts.find((o) => w.length > 3 && o.label.toLowerCase().includes(w)) ??
    null
  );
}

function answer(q: FormQuestion, a: Partial<Answer> & Pick<Answer, "value" | "source" | "confidence">): Answer {
  return {
    key: q.key,
    label: q.label,
    type: q.type,
    required: q.required,
    display: null,
    factRefs: [],
    status: "ready",
    note: null,
    humanTaskId: null,
    ...a,
  };
}

/** Typed value for a question from a raw value (select → option value, boolean → yes/no option or boolean). */
function coerce(q: FormQuestion, raw: unknown): { value: Answer["value"]; display: string | null } | null {
  if (raw === null || raw === undefined || raw === "") return null;
  if (q.type === "select" || (q.type === "boolean" && q.options?.length)) {
    const o = pickOption(q, typeof raw === "boolean" ? raw : String(raw));
    return o ? { value: o.value, display: o.label } : null;
  }
  if (q.type === "multi_select") {
    const list = Array.isArray(raw) ? raw.map(String) : [String(raw)];
    const picked = list.map((x) => pickOption(q, x)).filter(Boolean) as { value: string; label: string }[];
    return picked.length ? { value: picked.map((p) => p.value), display: picked.map((p) => p.label).join(", ") } : null;
  }
  if (q.type === "boolean") {
    if (typeof raw === "boolean") return { value: raw, display: raw ? "Yes" : "No" };
    if (/^(yes|true)$/i.test(String(raw).trim())) return { value: true, display: "Yes" };
    if (/^(no|false)$/i.test(String(raw).trim())) return { value: false, display: "No" };
    return null;
  }
  if (q.type === "number") {
    const n = Number(String(raw).replace(/[^\d.-]/g, ""));
    return Number.isFinite(n) ? { value: n, display: String(n) } : null;
  }
  return { value: typeof raw === "string" ? raw : JSON.stringify(raw), display: null };
}

const CURRENCY_IN_LABEL: [RegExp, string][] = [
  [/\b(usd|us\$)|\$/i, "USD"],
  [/\b(eur)\b|€/i, "EUR"],
  [/\b(gbp)\b|£/i, "GBP"],
  [/\b(inr|lpa|lakhs?)\b|₹/i, "INR"],
  [/\b(aed)\b/i, "AED"],
  [/\b(sgd)\b/i, "SGD"],
];

/**
 * Pay for a form field: readable text ("INR 96,00,000–1,20,00,000 a year"), or a number for a numeric field (in lakhs
 * when the label says LPA). A field
 * that asks in another currency than the one on file is left for drafting (no silent conversion).
 */
function pay(v: unknown, q: FormQuestion): unknown {
  if (!isMoneyAmount(v) && !isMoneyRange(v)) return v;
  const asked = CURRENCY_IN_LABEL.find(([re]) => re.test(q.label))?.[1];
  if (asked && asked !== v.currency.toUpperCase()) return null;
  if (q.type !== "number") return formatMoney(v);
  const n = moneyNumber(v);
  // "CTC (LPA)" asks in lakhs.
  return n !== null && /\b(lpa|lakhs?)\b/i.test(q.label) ? Math.round((n / 100_000) * 100) / 100 : n;
}

/** Logistics facts → form answers. Each rule gets the fact's value (possibly undefined), the question and all facts. */
const LOGISTICS_RULES: [RegExp, string, (v: unknown, q: FormQuestion, all: Record<string, unknown>) => unknown][] = [
  [
    /notice period/i,
    "notice_period_days",
    (v) => (v === undefined ? null : Number(v) === 0 ? "Immediately" : `${v} days`),
  ],
  [/current (ctc|compensation|salary)/i, "current_ctc", pay],
  [
    /expected (ctc|compensation|salary)|salary expectation|desired (salary|compensation)|compensation expectation/i,
    "expected_ctc",
    pay,
  ],
  [/relocat/i, "willing_to_relocate", (v) => v],
  [
    /start date|earliest.*start|when can you (start|join)/i,
    "earliest_start_date",
    // Without a start date on file, the notice period says it.
    (v, _q, all) => {
      if (v !== undefined && v !== null && v !== "") return v;
      const n = all.notice_period_days;
      if (n === undefined || n === null || n === "") return null;
      return Number(n) === 0 ? "Immediately" : `Within ${n} days of an offer`;
    },
  ],
  [/reason for (leaving|change)|why are you (leaving|looking)/i, "reason_for_change", (v) => v],
  [/pronoun/i, "pronouns", (v) => v],
];
/** The value logistics facts give a form question (before coercing it to the field), or null when they don't. */
export function logisticsValue(q: FormQuestion, logistics: Record<string, unknown>): unknown {
  const rule = LOGISTICS_RULES.find(([re]) => re.test(q.label));
  const v = rule ? rule[2](logistics[rule[1]] ?? undefined, q, logistics) : null;
  return v === undefined ? null : v;
}

const EEO_RULES: [RegExp, string][] = [
  [/gender|sex\b/i, "eeo_gender"],
  [/race|ethnic|hispanic|latin/i, "eeo_race_ethnicity"],
  [/veteran|military/i, "eeo_veteran"],
  [/disabilit/i, "eeo_disability"],
];

function widgetFor(q: FormQuestion): Widget {
  if ((q.type === "select" || q.type === "boolean") && q.options && q.options.length >= 2)
    return { type: "single_select", options: q.options.map((o) => ({ value: o.value, label: o.label })) };
  if (q.type === "boolean")
    return {
      type: "single_select",
      options: [
        { value: "yes", label: "Yes" },
        { value: "no", label: "No" },
      ],
    };
  if (q.type === "multi_select" && q.options && q.options.length >= 2)
    return { type: "multi_select", options: q.options.map((o) => ({ value: o.value, label: o.label })) };
  if (q.type === "number") return { type: "number" };
  if (q.type === "date") return { type: "date" };
  return q.type === "textarea" ? { type: "long_text" } : { type: "short_text" };
}

/**
 * Builds the answer set for a posting's form (SPEC §10.2): standard fields from the profile, logistics and EEO from
 * facts, then the question bank, then drafted answers (audited later). Low-confidence or legal answers to required
 * questions become human tasks that block the package.
 */
export async function buildAnswerSet(args: {
  applicationId: string;
  posting: { companyName: string; title: string; descriptionMd: string; atsType: string | null };
  questions: FormQuestion[];
  resumeArtifactId: string | null;
  letterArtifactId: string | null;
  parentRunId?: string | null;
  /** What answering a human task triggers next: finish the package (default) or re-run the apply. */
  next?: "package" | "apply";
}): Promise<{ answers: Answer[]; generated: ExtraText[]; runId: string | null; openTasks: string[] }> {
  const logistics = await keyValueMap("logistics");
  const profile = await buildMasterProfile();
  const facts = await listFacts();
  const links = facts.filter((f) => f.kind === "link").map((f) => f.body as { label: string; url: string });
  const allLinks = [...links, ...profile.basics.links];
  const link = (re: RegExp) => allLinks.find((l) => re.test(l.label) || re.test(l.url))?.url ?? null;
  const current = facts
    .filter((f) => f.kind === "experience" && !(f.body as { end?: string | null }).end)
    .map((f) => f.body as { title: string; org: string })[0];
  const fullName = String(logistics.full_name ?? profile.basics.name ?? "").trim();
  const [first, ...rest] = fullName.split(/\s+/);
  const std: Record<string, unknown> = {
    first_name: first,
    last_name: rest.join(" "),
    full_name: fullName,
    preferred_name: first,
    email: logistics.email ?? profile.basics.email,
    phone: logistics.phone ?? profile.basics.phone,
    location: logistics.current_location ?? profile.basics.location ?? "Bengaluru, Karnataka, India",
    linkedin: link(/linkedin/i),
    github: link(/github/i),
    website: link(/portfolio|website|blog|personal/i),
    current_company: current?.org,
    current_title: current?.title,
    pronouns: logistics.pronouns,
  };

  const out: Answer[] = [];
  const pending: FormQuestion[] = [];
  for (const q of args.questions) {
    if (q.standard === "resume") {
      out.push(
        answer(q, {
          value: args.resumeArtifactId,
          source: "artifact",
          confidence: 1,
          status: args.resumeArtifactId ? "ready" : "needs_user",
        }),
      );
      continue;
    }
    if (q.standard === "cover_letter") {
      out.push(
        answer(q, {
          value: args.letterArtifactId,
          source: "artifact",
          confidence: 1,
          status: args.letterArtifactId ? "ready" : q.required ? "needs_user" : "skipped",
        }),
      );
      continue;
    }
    if (q.standard && std[q.standard] !== undefined && std[q.standard] !== null && std[q.standard] !== "") {
      const c = coerce(q, std[q.standard]);
      if (c) {
        out.push(answer(q, { ...c, source: "profile", confidence: 1 }));
        continue;
      }
    }
    if (q.type === "file") {
      out.push(
        answer(q, {
          value: null,
          source: "default",
          confidence: 0,
          status: q.required ? "needs_user" : "skipped",
          note: "file upload the system has no artifact for",
        }),
      );
      continue;
    }
    const eeo =
      q.group === "eeo" || EEO_RULES.some(([re]) => re.test(q.label))
        ? EEO_RULES.find(([re]) => re.test(q.label))
        : undefined;
    if (q.group === "eeo" || eeo) {
      const wanted = eeo ? (logistics[eeo[1]] ?? "Decline to self-identify") : "Decline to self-identify";
      const c = coerce(q, wanted) ?? (q.options ? coerce(q, "decline") : null);
      if (c) {
        out.push(answer(q, { ...c, source: "facts", confidence: 1, note: "voluntary self-identification" }));
        continue;
      }
      if (!q.required) {
        out.push(answer(q, { value: null, source: "default", confidence: 1, status: "skipped" }));
        continue;
      }
    }
    const ruled = logisticsValue(q, logistics);
    if (ruled !== null) {
      const c = coerce(q, ruled);
      if (c) {
        out.push(answer(q, { ...c, source: "facts", confidence: 0.95 }));
        continue;
      }
    }
    const bank = await findAnswer(q.label, {
      company: args.posting.companyName,
      ats: args.posting.atsType ?? undefined,
    });
    if (bank) {
      const raw = (bank.answer as { value?: unknown } | null)?.value ?? bank.answer;
      const c = coerce(q, raw);
      if (c) {
        await markAnswerUsed(bank.id);
        out.push(answer(q, { ...c, source: "question_bank", confidence: bank.confidence ?? 0.9 }));
        continue;
      }
    }
    pending.push(q);
  }

  // Draft the rest from facts.
  let runId: string | null = null;
  const generated: ExtraText[] = [];
  if (pending.length) {
    const res = await extract({
      agent: "tailor",
      effort: "medium",
      prompt: prompt("answer_writer"),
      schema: DraftAnswers,
      context: [profileToContext(profile, { includeLogistics: true }), await styleContext(["answers"])]
        .filter(Boolean)
        .join("\n\n"),
      content: `<posting>\n${args.posting.title} at ${args.posting.companyName}\n\n${args.posting.descriptionMd.slice(0, 5000)}\n</posting>\n\n<questions>\n${JSON.stringify(
        pending.map((q) => ({
          key: q.key,
          label: q.label,
          description: q.description,
          type: q.type,
          required: q.required,
          options: q.options?.map((o) => o.label) ?? null,
        })),
        null,
        1,
      )}\n</questions>`,
      entityRef: { kind: "application", id: args.applicationId },
      parentRunId: args.parentRunId,
      input: { questions: pending.length },
      maxTokens: 12_000,
    });
    runId = res.runId;
    const drafts = new Map((res.output?.answers ?? []).map((d) => [d.key, d]));
    for (const q of pending) {
      const d = drafts.get(q.key);
      const c = d ? coerce(q, q.type === "multi_select" ? d.values : d.value) : null;
      const legal = LEGAL.test(`${q.label} ${q.description ?? ""}`);
      const confidence = d ? Math.min(d.confidence, legal ? 0.5 : 1) : 0;
      const ok = !!c && confidence >= CONFIDENCE_MIN;
      out.push(
        answer(q, {
          value: c?.value ?? null,
          display: c?.display ?? null,
          source: "generated",
          factRefs: d?.factRefs ?? [],
          confidence,
          status: ok ? "ready" : q.required ? "needs_user" : "skipped",
          note: legal ? "legal attestation: the candidate answers this" : (d?.note ?? null),
        }),
      );
      if (ok && (q.type === "text" || q.type === "textarea") && typeof c!.value === "string" && c!.value.length > 30) {
        generated.push({ id: q.key, kind: "answer", text: c!.value, factRefs: d?.factRefs ?? [] });
      }
    }
  }

  // Required questions the system cannot answer go to the candidate (and then into the question bank).
  const openTasks: string[] = [];
  for (const a of out) {
    if (a.status !== "needs_user") continue;
    const q = args.questions.find((x) => x.key === a.key)!;
    if (q.type === "file") continue;
    const t = await openHumanTask({
      kind: "question",
      prompt: `${args.posting.companyName} · ${args.posting.title}: ${q.label}`,
      widget: widgetFor(q),
      context: {
        applicationId: args.applicationId,
        key: q.key,
        question: q.label,
        suggestion: a.display ?? a.value,
        note: a.note,
      },
      entityRef: { kind: "application", id: args.applicationId },
      blockingJob: {
        queue: "package.answer",
        data: {
          applicationId: args.applicationId,
          key: q.key,
          next: args.next ?? "package",
          label: q.label,
          type: q.type,
        },
      },
      expiresInMinutes: 3 * 24 * 60,
      priority: "normal",
    });
    a.humanTaskId = t.id;
    openTasks.push(t.id);
  }
  return { answers: out, generated, runId, openTasks };
}

/** Applies the candidate's answer to one question of an application's answer set. */
export function applyUserAnswer(answers: Answer[], key: string, raw: unknown, questions?: FormQuestion[]): Answer[] {
  return answers.map((a) => {
    if (a.key !== key) return a;
    const q: FormQuestion = questions?.find((x) => x.key === key) ?? {
      key,
      label: a.label,
      description: null,
      type: a.type,
      required: a.required,
      options: null,
      standard: null,
      group: null,
    };
    const c = coerce(q, raw) ?? { value: raw as Answer["value"], display: null };
    return {
      ...a,
      value: c.value,
      display: c.display,
      source: "user",
      confidence: 1,
      status: "ready",
      humanTaskId: null,
    };
  });
}
