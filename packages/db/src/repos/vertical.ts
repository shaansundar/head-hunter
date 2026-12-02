import {
  cleanSearch,
  emptyVerticalState,
  nextOpenVerticalQuestion,
  TrackSearch,
  type VerticalState,
  verticalDecision,
  type WidgetAnswer,
} from "@hh/core";
import { and, desc, eq } from "drizzle-orm";
import { getDb } from "../client";
import { publish } from "../events";
import { enqueue } from "../queue";
import { conversations } from "../schema";

/**
 * A new vertical on request (ADR 010), stored as a `conversations` row of kind "vertical" whose `state` is a
 * VerticalState. The dashboard starts it, records answers and edits; the worker plans (questions), drafts (follow-ups
 * or the track) and activates the confirmed track.
 */
const KIND = "vertical";

export interface Vertical {
  id: string;
  status: string;
  state: VerticalState;
  createdAt: Date;
}

const asV = (r: typeof conversations.$inferSelect): Vertical => ({
  id: r.id,
  status: r.status,
  state: r.state as unknown as VerticalState,
  createdAt: r.createdAt,
});

/** The vertical in progress, if any (finished and discarded ones are kept for the record). */
export async function activeVertical(): Promise<Vertical | null> {
  const [r] = await getDb()
    .select()
    .from(conversations)
    .where(and(eq(conversations.kind, KIND), eq(conversations.status, "active")))
    .orderBy(desc(conversations.createdAt))
    .limit(1);
  return r ? asV(r) : null;
}

export async function getVertical(id: string): Promise<Vertical | null> {
  const [r] = await getDb()
    .select()
    .from(conversations)
    .where(and(eq(conversations.id, id), eq(conversations.kind, KIND)))
    .limit(1);
  return r ? asV(r) : null;
}

/** Changes the state under a row lock (the worker and the dashboard can write at once). */
export async function mutateVertical(
  id: string,
  fn: (s: VerticalState) => void,
  status?: string,
): Promise<VerticalState> {
  const next = await getDb().transaction(async (t) => {
    const [row] = await t
      .select()
      .from(conversations)
      .where(and(eq(conversations.id, id), eq(conversations.kind, KIND)))
      .for("update");
    if (!row) throw new Error(`vertical ${id} not found`);
    const s = structuredClone(row.state) as unknown as VerticalState;
    fn(s);
    await t
      .update(conversations)
      .set({ state: s as unknown as Record<string, unknown>, updatedAt: new Date(), ...(status ? { status } : {}) })
      .where(eq(conversations.id, id));
    return s;
  });
  await publish({ type: "vertical.changed", id });
  return next;
}

export const MAX_REQUEST_CHARS = 1_000;

/**
 * Starts a vertical from the owner's description; the planner starts thinking right away. A vertical already in
 * progress is set aside (one at a time).
 */
export async function startVertical(request: string): Promise<Vertical> {
  const text = request.trim().slice(0, MAX_REQUEST_CHARS);
  if (!text) throw new Error("Describe the role first");
  const current = await activeVertical();
  if (current)
    await getDb()
      .update(conversations)
      .set({ status: "archived", updatedAt: new Date() })
      .where(eq(conversations.id, current.id));
  const [row] = await getDb()
    .insert(conversations)
    .values({
      kind: KIND,
      title: `New vertical: ${text.slice(0, 80)}`,
      status: "active",
      state: emptyVerticalState(text) as never,
    })
    .returning();
  await enqueue("vertical.plan", { conversationId: row!.id }, { singletonKey: `v-plan:${row!.id}` });
  await publish({ type: "vertical.changed", id: row!.id });
  return asV(row!);
}

/** Queues a draft (follow-ups or the track) once every question is closed. */
async function queueDraft(id: string) {
  await enqueue("vertical.draft", { conversationId: id }, { singletonKey: `v-draft:${id}:${Date.now()}` });
}

/**
 * Records an answer. Choosing not to hunt for a weak fit stops the vertical; once no question is open, the drafter
 * runs. No model is needed here: the drafter reads every answer (option labels, money, or the owner's own words).
 */
export async function answerVerticalQuestion(id: string, questionId: string, answer: WidgetAnswer) {
  let draft = false;
  const s = await mutateVertical(id, (st) => {
    if (st.phase !== "asking") throw new Error(`not asking (${st.phase})`);
    const q = st.questions.find((x) => x.id === questionId);
    if (!q) throw new Error(`question ${questionId} not found`);
    q.answer = answer;
    q.answeredAt = new Date().toISOString();
    q.status = answer.kind === "skip" ? "skipped" : "answered";
    if (verticalDecision(st).stop) {
      st.phase = "stopped";
      st.finishedAt = new Date().toISOString();
      return;
    }
    if (!nextOpenVerticalQuestion(st)) {
      st.phase = "drafting";
      st.result = null;
      st.draft = { status: "running", error: null, runId: null, startedAt: new Date().toISOString() };
      draft = true;
    }
  });
  if (s.phase === "stopped") await setVerticalStatus(id, "stopped");
  if (draft) await queueDraft(id);
  return s;
}

/** Goes back to a question to change its answer (from the questions or the review): the draft is redone after. */
export async function reopenVerticalQuestion(id: string, questionId: string) {
  return mutateVertical(id, (st) => {
    if (!["asking", "review"].includes(st.phase)) throw new Error(`can't change answers now (${st.phase})`);
    const q = st.questions.find((x) => x.id === questionId);
    if (!q) throw new Error(`question ${questionId} not found`);
    q.status = "open";
    st.phase = "asking";
    st.result = null;
  });
}

const VerticalEdits = TrackSearch.partial();

/** The owner's edits on the review screen: the track's title and search, or the additions when widening. */
export async function editVerticalResult(id: string, edits: { title?: string; search?: Partial<TrackSearch> }) {
  const search = edits.search ? VerticalEdits.parse(edits.search) : null;
  return mutateVertical(id, (st) => {
    if (st.phase !== "review" || !st.result) throw new Error(`nothing to edit (${st.phase})`);
    const r = st.result;
    if (r.kind === "create") {
      if (edits.title?.trim()) r.hypothesis.title = edits.title.trim().slice(0, 120);
      if (search) r.hypothesis.search = cleanSearch({ ...r.hypothesis.search, ...search });
    } else if (search) r.added = cleanSearch({ ...r.added, ...search });
  });
}

/** The owner confirmed: the worker creates (or widens) the track and starts hunting. */
export async function confirmVertical(id: string) {
  await mutateVertical(id, (st) => {
    if (st.phase !== "review" || !st.result) throw new Error(`nothing to confirm (${st.phase})`);
    if (st.result.kind === "create" && !st.result.hypothesis.search.titles.length)
      throw new Error("Add at least one job title to search for");
    st.phase = "saving";
  });
  await enqueue("vertical.finish", { conversationId: id }, { singletonKey: `v-finish:${id}` });
}

/** Tries the failed (or stuck) step again: the plan or the draft. */
export async function retryVertical(id: string) {
  const now = new Date().toISOString();
  const s = await mutateVertical(id, (st) => {
    if (st.phase === "thinking") st.plan = { status: "running", error: null, runId: null, startedAt: now };
    else if (st.phase === "drafting") st.draft = { status: "running", error: null, runId: null, startedAt: now };
    else throw new Error(`nothing to retry (${st.phase})`);
  });
  if (s.phase === "thinking")
    await enqueue("vertical.plan", { conversationId: id }, { singletonKey: `v-plan:${id}:${Date.now()}` });
  else await queueDraft(id);
}

export async function setVerticalStatus(id: string, status: "done" | "stopped" | "archived") {
  await getDb().update(conversations).set({ status, updatedAt: new Date() }).where(eq(conversations.id, id));
  await publish({ type: "vertical.changed", id });
}

/** Sets a vertical aside without creating anything. */
export async function discardVertical(id: string) {
  await setVerticalStatus(id, "archived");
}

export type { VerticalState };
