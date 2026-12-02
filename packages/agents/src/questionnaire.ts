import { expireSession, markSessionOk } from "@hh/browser";
import {
  BASICS_KV,
  type FactSource,
  isMoneyAmount,
  isMoneyRange,
  itemKey,
  normalizeYm,
  PreparedQuestion,
  QUESTION_KIND_ORDER,
  type QuestionnaireQuestion,
  type QuestionnaireState,
  type QWidget,
  storedValue,
} from "@hh/core";
import {
  enqueue,
  eq,
  getArtifact,
  getDb,
  getQuestionnaire,
  keyValueMap,
  maybePrepare,
  mutateQuestionnaire,
  profileImports,
  readArtifactFile,
  setKeyValueFact,
  storeArtifact,
} from "@hh/db";
import { extract } from "@hh/llm";
import { z } from "zod";
import { SITE_LOGINS } from "./browser-tasks";
import { LinkedInBlockedError, type LinkedInDeps, LinkedInSignedOutError, readOwnProfile } from "./linkedin";
import {
  type ExtractionSection,
  extractLinkedInProfile,
  ingestExtraction,
  ProfileExtraction,
  runProfileBuilder,
} from "./profile-builder";
import { prompt } from "./prompts";

/**
 * The profile questionnaire, worker side (ADR 007). The dashboard records answers (`@hh/db` repos/questionnaire);
 * here: reading the owner's LinkedIn profile, extracting both sources, the one reconciliation that prepares every
 * question, interpreting free-text answers, and writing the held items at the end.
 */

const Src = z.enum(["both", "resume", "linkedin"]);
const PE = ProfileExtraction.shape;
export const MergedProfile = ProfileExtraction.extend({
  links: z.array(PE.links.element.extend({ src: Src })),
  experiences: z.array(PE.experiences.element.extend({ src: Src })),
  skills: z.array(PE.skills.element.extend({ src: Src })),
  education: z.array(PE.education.element.extend({ src: Src })),
  certifications: z.array(PE.certifications.element.extend({ src: Src })),
  projects: z.array(PE.projects.element.extend({ src: Src })),
  publications: z.array(PE.publications.element.extend({ src: Src })),
  awards: z.array(PE.awards.element.extend({ src: Src })),
});
export type MergedProfile = z.infer<typeof MergedProfile>;

export const Reconciliation = z.object({
  profile: MergedProfile,
  questions: z.array(PreparedQuestion),
  notes: z.array(z.string()),
});
export type Reconciliation = z.infer<typeof Reconciliation>;

export const Interpretation = z.object({
  action: z.enum(["set", "keep", "drop", "unclear"]),
  value: z.string().nullable(),
  followUp: PreparedQuestion.nullable(),
  note: z.string().nullable(),
});
export type Interpretation = z.infer<typeof Interpretation>;

const MAX_QUESTIONS = 25;
/** Logistics the questionnaire never asks (application forms default them). */
const NEVER_ASK = /^(eeo_|pronouns)/;

const srcToSource = (src: string | undefined): FactSource => (src === "linkedin" ? "linkedin" : "resume");

async function extractionOf(importId: string | null): Promise<ProfileExtraction | null> {
  if (!importId) return null;
  const [imp] = await getDb().select().from(profileImports).where(eq(profileImports.id, importId)).limit(1);
  const p = ProfileExtraction.safeParse(imp?.extracted);
  return p.success ? p.data : null;
}

// ---------------------------------------------------------------------------------------------------------------
// LinkedIn and the two extractions

/** Browser task: reads the owner's LinkedIn profile as text and queues its extraction. */
export async function questionnaireReadLinkedIn(conversationId: string, deps: LinkedInDeps) {
  try {
    const r = await readOwnProfile(deps);
    if (!r?.text.trim()) throw new Error("LinkedIn returned no profile text");
    const art = await storeArtifact(Buffer.from(r.text, "utf8"), {
      kind: "linkedin_profile",
      mime: "text/plain",
      meta: { profileUrl: r.profileUrl, sections: Object.keys(r.sections) },
    });
    const [imp] = await getDb()
      .insert(profileImports)
      .values({ source: "linkedin", artifactId: art.id, filename: r.profileUrl, status: "queued" })
      .returning();
    await mutateQuestionnaire(conversationId, (s) => {
      s.linkedin = { status: "running", reason: null, importId: imp!.id, profileUrl: r.profileUrl };
    });
    // Reading the profile proves the session works: record it, so doctor and settings don't say "unknown".
    await markSessionOk("linkedin", SITE_LOGINS.linkedin!);
    await enqueue("profile.import", { importId: imp!.id, questionnaireId: conversationId, source: "linkedin" });
    return { sections: Object.keys(r.sections), chars: r.text.length };
  } catch (e) {
    const signedOut = e instanceof LinkedInSignedOutError;
    if (signedOut) await expireSession("linkedin");
    const reason = signedOut
      ? "LinkedIn is signed out (pnpm hh browser:login linkedin)"
      : e instanceof LinkedInBlockedError
        ? `LinkedIn is paused: ${e.reason}`
        : `Couldn't read LinkedIn: ${(e as Error).message.slice(0, 160)}`;
    await mutateQuestionnaire(conversationId, (s) => {
      s.linkedin = { status: "failed", reason, importId: null, profileUrl: null };
    });
    await maybePrepare(conversationId);
    return { failed: reason };
  }
}

/**
 * `profile.import` for the questionnaire: extracts the resume or the LinkedIn text without writing facts, then
 * prepares the questions once both are in. Retryable failures throw (the job retries) and leave the step running.
 */
export async function questionnaireImport(importId: string, conversationId: string, source: "resume" | "linkedin") {
  if (source === "linkedin") {
    const [imp] = await getDb().select().from(profileImports).where(eq(profileImports.id, importId)).limit(1);
    const art = imp?.artifactId ? await getArtifact(imp.artifactId) : null;
    if (!art) throw new Error(`LinkedIn import ${importId} has no text`);
    await getDb().update(profileImports).set({ status: "running" }).where(eq(profileImports.id, importId));
    const res = await extractLinkedInProfile(importId, readArtifactFile(art).toString("utf8"));
    if (res.status !== "succeeded" && res.retryable) throw new Error(res.error ?? "retryable");
    const ok = res.status === "succeeded" && !!res.output;
    await getDb()
      .update(profileImports)
      .set({
        status: ok ? "done" : "failed",
        runId: res.runId,
        extracted: res.output ?? null,
        error: ok ? null : (res.error ?? res.status),
      })
      .where(eq(profileImports.id, importId));
    await mutateQuestionnaire(conversationId, (s) => {
      s.linkedin = ok
        ? { ...s.linkedin, status: "done", reason: null }
        : { ...s.linkedin, status: "failed", reason: "Couldn't make sense of the LinkedIn page text" };
    });
    await maybePrepare(conversationId);
    return res;
  }
  const res = await runProfileBuilder(importId, { ingest: false });
  if (res.status !== "succeeded" && res.retryable) throw new Error(res.error ?? "retryable");
  await mutateQuestionnaire(conversationId, (s) => {
    s.resume =
      res.status === "succeeded"
        ? { ...s.resume, status: "done", error: null }
        : { ...s.resume, status: "failed", error: res.error ?? `extraction ${res.status}` };
  });
  await maybePrepare(conversationId);
  return res;
}

// ---------------------------------------------------------------------------------------------------------------
// Reconciliation: one call prepares every question

function renderReconcileInput(
  resume: ProfileExtraction,
  linkedin: ProfileExtraction | null,
  linkedinNote: string | null,
  known: { logistics: Record<string, unknown>; preference: Record<string, unknown> },
): string {
  return [
    "<mode>reconcile</mode>",
    `<resume_extraction>\n${JSON.stringify(resume)}\n</resume_extraction>`,
    linkedin
      ? `<linkedin_extraction>\n${JSON.stringify(linkedin)}\n</linkedin_extraction>`
      : `<linkedin_unavailable>${linkedinNote ?? "LinkedIn wasn't read"}</linkedin_unavailable>`,
    `<known_facts>\n${JSON.stringify(known)}\n</known_facts>`,
    "Merge the profile and prepare the questions.",
  ].join("\n\n");
}

/** Drops questions the dashboard couldn't apply, fixes widgets, orders by kind and caps the count. */
export function sanitizeQuestions(profile: MergedProfile, questions: PreparedQuestion[]): PreparedQuestion[] {
  const out: PreparedQuestion[] = [];
  const ids = new Set<string>();
  for (const q of questions) {
    const t = q.target;
    if (t.type === "field" || t.type === "include") {
      const items = (profile as unknown as Record<string, unknown[]>)[t.section];
      if (!Array.isArray(items) || t.index < 0 || t.index >= items.length) continue;
      const eduFields = ["degree", "field", "institution", "grade", "start", "end"];
      const expFields = ["title", "org", "location", "start", "end", "employmentType"];
      if (t.type === "field" && !(t.section === "education" ? eduFields : expFields).includes(t.field)) continue;
    }
    if (t.type === "logistics" && NEVER_ASK.test(t.key)) continue;
    const w = { ...q.widget };
    if ((w.type === "single_select" || w.type === "multi_select") && (w.options?.length ?? 0) < 2)
      Object.assign(w, { type: "short_text", options: null });
    let id = (q.id || "q").replace(/[^a-z0-9_-]+/gi, "-").slice(0, 40) || "q";
    while (ids.has(id)) id = `${id}-${ids.size}`;
    ids.add(id);
    out.push({ ...q, id, widget: w });
  }
  const rank = (k: string) => QUESTION_KIND_ORDER.indexOf(k as never);
  return out
    .map((q, i) => ({ q, i }))
    .sort((a, b) => rank(a.q.kind) - rank(b.q.kind) || a.i - b.i)
    .map((x) => x.q)
    .slice(0, MAX_QUESTIONS);
}

const W = (p: Partial<QWidget> & Pick<QWidget, "type">): QWidget => ({
  options: null,
  unit: null,
  currency: null,
  placeholder: null,
  ...p,
});
const logisticsQ = (key: string, question: string, widget: QWidget, why: string | null = null): PreparedQuestion => ({
  id: key.replace(/_/g, "-"),
  kind: "logistics",
  question,
  why,
  sources: null,
  widget,
  target: { type: "logistics", key: key as never },
});

/**
 * What application forms always ask (SPEC §10.2). The model is told to ask these, but if it misses one that isn't
 * known yet, the standard question is added. The start date is asked only when the notice period isn't known or asked
 * (forms derive it from the notice period otherwise).
 */
export const REQUIRED_LOGISTICS: PreparedQuestion[] = [
  logisticsQ(
    "current_ctc",
    "What is your current annual pay (CTC)?",
    W({ type: "number", unit: "LPA", currency: "INR", placeholder: "e.g. 30" }),
  ),
  logisticsQ(
    "expected_ctc",
    "What annual pay range are you looking for in your next role?",
    W({ type: "money_range", currency: "INR" }),
  ),
  logisticsQ(
    "notice_period_days",
    "How many days' notice would you need to give before starting a new job?",
    W({ type: "number", unit: "days", placeholder: "e.g. 30" }),
  ),
  logisticsQ(
    "willing_to_relocate",
    "Would you move out of Bengaluru for the right role?",
    W({
      type: "single_select",
      options: [
        { value: "no", label: "No, Bengaluru only" },
        { value: "india", label: "Yes, within India" },
        { value: "international", label: "Yes, including abroad" },
      ],
    }),
  ),
  logisticsQ(
    "work_authorization",
    "Where are you allowed to work without needing a visa sponsored?",
    W({
      type: "single_select",
      options: [
        { value: "india_only", label: "India only: I'd need visa sponsorship to work in another country" },
        { value: "india_and_more", label: "India, and I also hold a work permit for another country" },
      ],
    }),
    "Application forms ask whether you need sponsorship",
  ),
];
const START_DATE_Q = logisticsQ(
  "earliest_start_date",
  "How soon could you start a new job?",
  W({
    type: "single_select",
    options: [
      { value: "now", label: "Immediately" },
      { value: "2w", label: "Within 2 weeks" },
      { value: "1m", label: "Within a month" },
      { value: "3m", label: "In 1 to 3 months" },
    ],
  }),
);

/** Adds the standard question for each required logistics key that is neither known nor already asked. */
export function withRequiredLogistics(
  questions: PreparedQuestion[],
  known: Record<string, unknown>,
): PreparedQuestion[] {
  const asked = new Set(questions.flatMap((q) => (q.target.type === "logistics" ? [q.target.key as string] : [])));
  const has = (k: string) => asked.has(k) || (known[k] !== undefined && known[k] !== null && known[k] !== "");
  const ids = new Set(questions.map((q) => q.id));
  const add = [...REQUIRED_LOGISTICS, ...(has("notice_period_days") ? [] : [START_DATE_Q])].filter(
    (q) => q.target.type === "logistics" && !has(q.target.key) && !ids.has(q.id),
  );
  if (!add.length) return questions;
  const rank = (k: string) => QUESTION_KIND_ORDER.indexOf(k as never);
  return [...questions, ...add]
    .map((q, i) => ({ q, i }))
    .sort((a, b) => rank(a.q.kind) - rank(b.q.kind) || a.i - b.i)
    .map((x) => x.q);
}

const toOpen = (q: PreparedQuestion, parentId: string | null = null): QuestionnaireQuestion => ({
  ...q,
  status: "open",
  answer: null,
  answeredAt: null,
  followUp: "none",
  parentId,
});

/**
 * `questionnaire.prepare`: reconciles the resume with LinkedIn and prepares every question. Everything no question
 * is about is written right away as confirmed facts; items with a question are held until the end.
 */
export async function prepareQuestionnaire(conversationId: string) {
  const q = await getQuestionnaire(conversationId);
  if (!q) throw new Error(`questionnaire ${conversationId} not found`);
  const s = q.state;
  if (s.analysis.status !== "running") return { skipped: `analysis is ${s.analysis.status}` };
  const resume = await extractionOf(s.resume.importId);
  const linkedin = s.linkedin.status === "done" ? await extractionOf(s.linkedin.importId) : null;
  const fail = (error: string) =>
    mutateQuestionnaire(conversationId, (st) => {
      st.analysis = { ...st.analysis, status: "failed", error };
    });
  if (!resume) {
    await fail("The resume's extraction is missing: upload it again");
    return { failed: "no resume extraction" };
  }
  const known = { logistics: await keyValueMap("logistics"), preference: await keyValueMap("preference") };
  const res = await extract({
    agent: "interviewer",
    prompt: prompt("questionnaire"),
    schema: Reconciliation,
    content: [{ type: "text", text: renderReconcileInput(resume, linkedin, s.linkedin.reason, known) }],
    entityRef: { kind: "conversation", id: conversationId },
    input: { conversationId, mode: "reconcile", linkedin: !!linkedin },
  });
  if (res.status !== "succeeded" || !res.output) {
    if (res.retryable) throw new Error(res.error ?? "retryable");
    await fail(res.error ?? `analysis ${res.status}`);
    return { failed: res.error ?? res.status };
  }
  const profile = res.output.profile;
  if (!linkedin) for (const sec of SECTIONS) for (const it of profile[sec] as { src: string }[]) it.src = "resume";
  const questions = withRequiredLogistics(sanitizeQuestions(profile, res.output.questions), known.logistics);
  const held = new Set<string>();
  const askedKeys = new Set<string>();
  for (const x of questions) {
    if (x.target.type === "field" || x.target.type === "include") held.add(itemKey(x.target.section, x.target.index));
    if (x.target.type === "basics") askedKeys.add(BASICS_KV[x.target.field].key);
    if (x.target.type === "logistics") askedKeys.add(x.target.key);
  }
  await writeProfile(conversationId, profile, res.runId, {
    skip: (sec, i) => held.has(itemKey(sec, i)),
    verifiedOf: () => true,
  });
  // Basics and logistics nobody is asked about: confirmed now.
  const provenance = { runId: res.runId, questionnaire: conversationId };
  const kv: { key: string; kind: "logistics" | "preference"; value: unknown }[] = [
    ...Object.entries(BASICS_KV).map(([f, m]) => ({
      key: m.key,
      kind: m.kind,
      value: profile.basics[f as keyof typeof BASICS_KV],
    })),
    { key: "notice_period_days", kind: "logistics", value: profile.logistics.noticePeriodDays },
    { key: "current_ctc", kind: "logistics", value: profile.logistics.currentCtc },
    { key: "expected_ctc", kind: "logistics", value: profile.logistics.expectedCtc },
  ];
  for (const { key, kind, value } of kv) {
    if (value === null || value === undefined || value === "" || askedKeys.has(key)) continue;
    await setKeyValueFact(kind, key, value, "resume", { verified: true, provenance });
  }
  await mutateQuestionnaire(conversationId, (st) => {
    st.merged = profile as unknown as Record<string, unknown>;
    st.held = [...held];
    st.decisions = {};
    st.questions = questions.map((x) => toOpen(x));
    st.notes = res.output!.notes;
    st.analysis = { ...st.analysis, status: "done", error: null, runId: res.runId };
    st.phase = "asking";
  });
  return { questions: questions.length, held: held.size };
}

const SECTIONS: ExtractionSection[] = [
  "links",
  "experiences",
  "skills",
  "education",
  "certifications",
  "projects",
  "publications",
  "awards",
];

async function writeProfile(
  conversationId: string,
  profile: MergedProfile,
  runId: string,
  opts: {
    skip: (s: ExtractionSection, i: number) => boolean;
    verifiedOf: (s: ExtractionSection, i: number) => boolean;
  },
) {
  const p = profile as unknown as Record<string, { src?: string }[]>;
  return ingestExtraction(profile, conversationId, runId, {
    skipBasics: true,
    skip: opts.skip,
    verifiedOf: opts.verifiedOf,
    sourceOf: (sec, i) => srcToSource(p[sec]?.[i]?.src),
    provenance: { questionnaire: conversationId },
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Free-text answers

/**
 * The value an interpreted answer to a logistics, preference or basics question is stored as, or undefined when the
 * model's value doesn't fit the widget (the candidate's own words stay saved then). Selects store labels; a number
 * with a currency becomes money in whole units, in the currency the candidate stated.
 */
export function kvFromInterpretation(widget: QWidget, out: Interpretation | null): unknown {
  if (out?.action !== "set" || out.value === null || !out.value.trim()) return undefined;
  const raw = out.value.trim();
  let v: unknown = raw;
  try {
    v = JSON.parse(raw);
  } catch {
    // a plain string
  }
  const num = (x: unknown) => {
    const n = typeof x === "number" ? x : Number(String(x).replace(/[^\d.-]/g, ""));
    return String(x).trim() !== "" && Number.isFinite(n) ? n : undefined;
  };
  switch (widget.type) {
    case "number":
    case "scale": {
      if (isMoneyAmount(v)) {
        const amount = num(v.amount);
        return amount === undefined ? undefined : { amount, currency: String(v.currency).toUpperCase() };
      }
      const n = num(v);
      return n === undefined ? undefined : storedValue(widget, n);
    }
    case "money_range": {
      if (!isMoneyRange(v)) return undefined;
      const min = v.min === null ? null : (num(v.min) ?? null);
      const max = v.max === null ? null : (num(v.max) ?? null);
      return min === null && max === null ? undefined : { min, max, currency: String(v.currency).toUpperCase() };
    }
    case "single_select":
      return typeof v === "string" ? storedValue(widget, v) : undefined;
    case "multi_select":
      return Array.isArray(v)
        ? storedValue(widget, v.map(String))
        : typeof v === "string"
          ? storedValue(widget, [v])
          : undefined;
    default:
      return typeof v === "string" ? v : String(raw);
  }
}

/**
 * `questionnaire.interpret`: turns a free-text answer into a decision. For an item: a field value or keep/drop, or one
 * follow-up question. For logistics, preferences and basics: a typed value plus a note with any conditions.
 */
export async function interpretAnswer(conversationId: string, questionId: string) {
  const qn = await getQuestionnaire(conversationId);
  const q = qn?.state.questions.find((x) => x.id === questionId);
  if (!qn || !q || q.followUp !== "pending" || q.answer?.kind !== "explain") return { skipped: true };
  const t = q.target;
  const kv =
    t.type === "basics"
      ? BASICS_KV[t.field]
      : t.type === "logistics" || t.type === "preference"
        ? { kind: t.type, key: t.key }
        : null;
  const item =
    t.type === "field" || t.type === "include"
      ? ((qn.state.merged?.[t.section] as unknown[] | undefined)?.[t.index] ?? null)
      : null;
  const res = await extract({
    agent: "interviewer",
    prompt: prompt("questionnaire"),
    schema: Interpretation,
    content: [
      {
        type: "text",
        text: [
          "<mode>interpret</mode>",
          `<question>${q.question}</question>`,
          `<target>${JSON.stringify(t)}</target>`,
          kv ? `<widget>${JSON.stringify(q.widget)}</widget>` : `<item>${JSON.stringify(item)}</item>`,
          `<sources>${JSON.stringify(q.sources)}</sources>`,
          `<answer>${q.answer.text}</answer>`,
        ].join("\n"),
      },
    ],
    entityRef: { kind: "conversation", id: conversationId },
    input: { conversationId, mode: "interpret", questionId },
  });
  if (res.status !== "succeeded" && res.retryable) throw new Error(res.error ?? "retryable");
  const out = res.status === "succeeded" ? res.output : null;
  const value = kv ? kvFromInterpretation(q.widget, out) : undefined;
  let write = false;
  await mutateQuestionnaire(conversationId, (s) => {
    const cur = s.questions.find((x) => x.id === questionId);
    if (cur?.followUp !== "pending") return; // re-answered meanwhile
    cur.followUp = "done";
    if (kv) {
      if (value !== undefined) write = true;
      else if (out?.followUp) {
        const at = s.questions.indexOf(cur);
        const n = s.questions.filter((x) => x.parentId === cur.id).length + 1;
        s.questions.splice(
          at + 1,
          0,
          toOpen({ ...out.followUp, id: `${cur.id}-more${n}`, kind: "followup", target: t }, cur.id),
        );
      }
      return;
    }
    if (t.type !== "field" && t.type !== "include") return;
    const key = itemKey(t.section, t.index);
    const it = ((s.merged?.[t.section] as Record<string, unknown>[] | undefined) ?? [])[t.index];
    if (out?.action === "set" && t.type === "field" && it) {
      const v = (out.value ?? "").trim();
      const date = t.field === "start" || t.field === "end";
      const settled = date ? (/^present$/i.test(v) && t.field === "end" ? null : normalizeYm(v)) : v || undefined;
      if (settled !== undefined && !(date && settled === null && t.field === "start")) {
        it[t.field] = settled;
        return;
      }
    }
    if ((out?.action === "keep" || out?.action === "drop") && t.type === "include") {
      s.decisions[key] = out.action;
      return;
    }
    if (out?.followUp) {
      const at = s.questions.indexOf(cur);
      const n = s.questions.filter((x) => x.parentId === cur.id).length + 1;
      s.questions.splice(
        at + 1,
        0,
        toOpen({ ...out.followUp, id: `${cur.id}-more${n}`, kind: "followup", target: t }, cur.id),
      );
      return;
    }
    if (s.decisions[key] !== "drop") s.decisions[key] = "unconfirmed";
  });
  // The answer's text was saved when it was given; a typed value (with the rest of the answer as a note) replaces it.
  if (kv && write)
    await setKeyValueFact(kv.kind, kv.key, value, "interview", {
      verified: true,
      note: out?.note ?? undefined,
      provenance: { questionnaire: conversationId, questionId },
    });
  return { action: out?.action ?? "failed", ...(kv ? { value } : {}) };
}

// ---------------------------------------------------------------------------------------------------------------
// The end

/** `questionnaire.finish`: writes the held items (dropped ones left out, skipped ones unconfirmed) and closes it. */
export async function finishQuestionnaireWork(conversationId: string) {
  const qn = await getQuestionnaire(conversationId);
  if (!qn) throw new Error(`questionnaire ${conversationId} not found`);
  const s: QuestionnaireState = qn.state;
  if (s.phase === "done") return { done: true };
  const merged = MergedProfile.safeParse(s.merged);
  let written = 0;
  if (merged.success && s.held.length) {
    const held = new Set(s.held);
    // Questions left open count as skipped.
    const open = new Set(
      s.questions
        .filter((x) => x.status === "open" && (x.target.type === "field" || x.target.type === "include"))
        .map((x) =>
          x.target.type === "field" || x.target.type === "include" ? itemKey(x.target.section, x.target.index) : "",
        ),
    );
    written = await writeProfile(conversationId, merged.data, s.analysis.runId ?? conversationId, {
      skip: (sec, i) => !held.has(itemKey(sec, i)) || s.decisions[itemKey(sec, i)] === "drop",
      verifiedOf: (sec, i) => s.decisions[itemKey(sec, i)] !== "unconfirmed" && !open.has(itemKey(sec, i)),
    });
  }
  await mutateQuestionnaire(
    conversationId,
    (st) => {
      st.phase = "done";
      st.finishedAt = new Date().toISOString();
    },
    "done",
  );
  return { written };
}
