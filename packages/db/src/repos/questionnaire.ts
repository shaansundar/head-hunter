import {
  BASICS_KV,
  emptyQuestionnaireState,
  itemKey,
  normalizeYm,
  type PreparedQuestion,
  type QuestionnaireQuestion,
  type QuestionnaireState,
  storedValue,
  type WidgetAnswer,
} from "@hh/core";
import { and, desc, eq } from "drizzle-orm";
import { getDb } from "../client";
import { publish } from "../events";
import { enqueue } from "../queue";
import { conversations } from "../schema";
import { getSetting } from "../settings-repo";
import { setKeyValueFact } from "./facts";

/**
 * The profile questionnaire (ADR 007), stored as a `conversations` row of kind "questionnaire" whose `state` is a
 * QuestionnaireState. The dashboard starts it, records answers and applies the ones that need no model; the worker
 * reads LinkedIn, extracts, prepares the questions, interprets free-text answers and writes the profile at the end.
 */
const KIND = "questionnaire";

export interface Questionnaire {
  id: string;
  status: string;
  state: QuestionnaireState;
  createdAt: Date;
}

const asQ = (r: typeof conversations.$inferSelect): Questionnaire => ({
  id: r.id,
  status: r.status,
  state: r.state as unknown as QuestionnaireState,
  createdAt: r.createdAt,
});

export async function latestQuestionnaire(): Promise<Questionnaire | null> {
  const [r] = await getDb()
    .select()
    .from(conversations)
    .where(eq(conversations.kind, KIND))
    .orderBy(desc(conversations.createdAt))
    .limit(1);
  return r ? asQ(r) : null;
}

export async function getQuestionnaire(id: string): Promise<Questionnaire | null> {
  const [r] = await getDb()
    .select()
    .from(conversations)
    .where(and(eq(conversations.id, id), eq(conversations.kind, KIND)))
    .limit(1);
  return r ? asQ(r) : null;
}

/** Changes the state under a row lock (the LinkedIn job, the resume job and answers can land at once). */
export async function mutateQuestionnaire(
  id: string,
  fn: (s: QuestionnaireState) => void,
  status?: string,
): Promise<QuestionnaireState> {
  const next = await getDb().transaction(async (t) => {
    const [row] = await t.select().from(conversations).where(eq(conversations.id, id)).for("update");
    if (!row) throw new Error(`questionnaire ${id} not found`);
    const s = structuredClone(row.state) as unknown as QuestionnaireState;
    fn(s);
    await t
      .update(conversations)
      .set({ state: s as unknown as Record<string, unknown>, updatedAt: new Date(), ...(status ? { status } : {}) })
      .where(eq(conversations.id, id));
    return s;
  });
  await publish({ type: "questionnaire.changed", id });
  return next;
}

/**
 * Starts a questionnaire (or returns the one in progress). LinkedIn is read in the background right away when a
 * session exists, while the owner uploads the resume.
 */
export async function startQuestionnaire(opts: { fresh?: boolean } = {}): Promise<Questionnaire> {
  const current = await latestQuestionnaire();
  if (current && current.status === "active" && !opts.fresh) return current;
  if (current?.status === "active")
    await getDb()
      .update(conversations)
      .set({ status: "archived", updatedAt: new Date() })
      .where(eq(conversations.id, current.id));
  const state = emptyQuestionnaireState();
  const li = (await getSetting("browser_sessions")).linkedin;
  if (!li || li.status === "expired") {
    state.linkedin = {
      status: "skipped",
      reason: li
        ? "Your LinkedIn session expired (pnpm hh browser:login linkedin)"
        : "LinkedIn isn't signed in (pnpm hh browser:login linkedin)",
      importId: null,
      profileUrl: null,
    };
  } else state.linkedin.status = "running";
  const [row] = await getDb()
    .insert(conversations)
    .values({ kind: KIND, title: "Profile questionnaire", status: "active", state: state as never })
    .returning();
  if (state.linkedin.status === "running")
    await enqueue(
      "browser",
      { task: "linkedin.self", conversationId: row!.id },
      { singletonKey: `linkedin-self:${row!.id}` },
    );
  await publish({ type: "questionnaire.changed", id: row!.id });
  return asQ(row!);
}

/** Queues the reconciliation once the resume is extracted and LinkedIn is done (or out of the picture). */
export async function maybePrepare(id: string): Promise<boolean> {
  let go = false;
  await mutateQuestionnaire(id, (s) => {
    const linkedinSettled = ["done", "skipped", "failed"].includes(s.linkedin.status);
    if (s.phase === "preparing" && s.resume.status === "done" && linkedinSettled && s.analysis.status === "pending") {
      s.analysis = { status: "running", error: null, runId: null, startedAt: new Date().toISOString() };
      go = true;
    }
  });
  if (go) await enqueue("questionnaire.prepare", { conversationId: id }, { singletonKey: `q-prepare:${id}` });
  return go;
}

/** The resume upload (question 1): extraction runs in the worker without writing facts. */
export async function attachResume(id: string, importId: string, filename: string) {
  await mutateQuestionnaire(id, (s) => {
    s.resume = { status: "running", importId, filename, error: null };
    s.analysis = { status: "pending", error: null, runId: null, startedAt: null };
    s.phase = "preparing";
  });
}

/** Stops waiting for LinkedIn (the owner chose to go on with the resume only). */
export async function skipLinkedIn(id: string) {
  await mutateQuestionnaire(id, (s) => {
    if (s.linkedin.status === "running")
      s.linkedin = { ...s.linkedin, status: "skipped", reason: "Skipped: continuing with your resume only" };
  });
  await maybePrepare(id);
}

/** Tries the failed step again: the analysis, or back to the upload when the resume failed. */
export async function retryQuestionnaire(id: string) {
  const s = await mutateQuestionnaire(id, (st) => {
    if (st.resume.status === "failed") {
      st.phase = "resume";
      st.resume = { status: "pending", importId: null, filename: null, error: null };
    } else if (st.analysis.status === "failed") st.analysis = { ...st.analysis, status: "pending", error: null };
  });
  if (s.phase === "preparing") await maybePrepare(id);
}

const textOf = (a: WidgetAnswer) => (a.kind === "explain" ? a.text.trim() : a.kind === "value" ? a.value : null);

/**
 * Records an answer and applies it when no model is needed: logistics, preferences and basics are written as
 * confirmed facts (select answers as their labels, amounts as money); item fields and keep/drop decisions update the
 * merged profile (written at the end). A free-text answer goes to the worker to interpret: for an item it may settle
 * a field or add a follow-up question; for logistics and preferences it becomes a typed value plus a note (the text is
 * saved meanwhile, so nothing is lost if the worker is down).
 */
export async function answerQuestion(id: string, questionId: string, answer: WidgetAnswer) {
  let kv: { kind: "logistics" | "preference"; key: string; value: unknown } | null = null;
  let interpret = false;
  const s = await mutateQuestionnaire(id, (st) => {
    const q = st.questions.find((x) => x.id === questionId);
    if (!q) throw new Error(`question ${questionId} not found`);
    // Re-answering drops the follow-ups the earlier answer produced.
    st.questions = st.questions.filter((x) => !(x.parentId === q.id && x.status === "open"));
    q.answer = answer;
    q.answeredAt = new Date().toISOString();
    q.status = answer.kind === "skip" ? "skipped" : "answered";
    q.followUp = "none";
    const t = q.target;
    const value = textOf(answer);
    if (t.type === "logistics" || t.type === "preference" || t.type === "basics") {
      const target = t.type === "basics" ? BASICS_KV[t.field] : { kind: t.type, key: t.key };
      if (value !== null && value !== "")
        kv = { ...target, value: answer.kind === "value" ? storedValue(q.widget, value) : value };
      if (answer.kind === "explain") {
        interpret = true;
        q.followUp = "pending";
      }
      return;
    }
    const key = itemKey(t.section, t.index);
    if (answer.kind === "skip") {
      if (st.decisions[key] !== "drop") st.decisions[key] = "unconfirmed";
      return;
    }
    if (t.type === "include") {
      const v = String(value ?? "").toLowerCase();
      if (answer.kind === "value") st.decisions[key] = /^(drop|remove|no|exclude)/.test(v) ? "drop" : "keep";
      else interpret = true;
    } else {
      const item = ((st.merged?.[t.section] as Record<string, unknown>[] | undefined) ?? [])[t.index];
      const raw = String(value ?? "").trim();
      // undefined = can't settle without the model.
      let settled: string | null | undefined;
      if (t.field === "start" || t.field === "end") {
        if (/^(present|current|now|ongoing|still there)$/i.test(raw)) settled = t.field === "end" ? null : undefined;
        else settled = normalizeYm(raw) ?? undefined;
      } else settled = answer.kind === "value" && raw ? raw : undefined;
      if (item && settled !== undefined) item[t.field] = settled;
      else interpret = true;
    }
    if (interpret) q.followUp = "pending";
  });
  if (kv) {
    const k = kv as { kind: "logistics" | "preference"; key: string; value: unknown };
    await setKeyValueFact(k.kind, k.key, k.value, "interview", {
      verified: true,
      provenance: { questionnaire: id, questionId },
    });
  }
  if (interpret)
    await enqueue(
      "questionnaire.interpret",
      { conversationId: id, questionId },
      { singletonKey: `q-interpret:${id}:${questionId}:${Date.now()}` },
    );
  return s;
}

/** Goes back to a question (to change an answer): it becomes open again. */
export async function reopenQuestion(id: string, questionId: string) {
  return mutateQuestionnaire(id, (st) => {
    const q = st.questions.find((x) => x.id === questionId);
    if (q) {
      q.status = "open";
      q.followUp = "none";
    }
  });
}

/** The owner confirmed the summary: the worker writes the held items and closes the questionnaire. */
export async function finishQuestionnaire(id: string) {
  await mutateQuestionnaire(id, (s) => {
    if (s.phase === "asking") s.phase = "saving";
  });
  await enqueue("questionnaire.finish", { conversationId: id }, { singletonKey: `q-finish:${id}` });
}

/**
 * Asks a finished questionnaire a few more questions (e.g. a required logistics key it missed): they're added at the
 * end and it reopens, so /profile shows them. Its items are already written, so nothing is held and finishing again
 * writes nothing twice.
 */
export async function reopenWithQuestions(id: string, questions: PreparedQuestion[]) {
  return mutateQuestionnaire(
    id,
    (s) => {
      const have = new Set(s.questions.map((q) => q.id));
      for (const q of questions)
        if (!have.has(q.id))
          s.questions.push({ ...q, status: "open", answer: null, answeredAt: null, followUp: "none", parentId: null });
      s.held = [];
      s.phase = "asking";
      s.finishedAt = null;
    },
    "active",
  );
}

export type { QuestionnaireQuestion, QuestionnaireState };
