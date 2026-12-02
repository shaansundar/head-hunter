import { type HumanTaskState, humanTaskMachine } from "@hh/core";
import { and, eq, inArray, lt } from "drizzle-orm";
import { getDb } from "../client";
import { publish } from "../events";
import { humanTasks } from "../schema";
import { recordEvent } from "./timeline";

export type HumanTask = typeof humanTasks.$inferSelect;
export type HumanTaskKind =
  | "captcha"
  | "login"
  | "question"
  | "verify"
  | "otp"
  | "fit_failed"
  | "review"
  | "checkpoint";

/**
 * Opens a human task (SPEC §6.6). `blockingJob` says what to resume when resolved:
 * { queue, data } re-enqueues a job, { agent, runId, toolUseId } resumes a suspended agent run.
 */
export async function createHumanTask(args: {
  kind: HumanTaskKind;
  prompt: string;
  widget?: unknown;
  context?: Record<string, unknown>;
  entityRef?: { kind: string; id: string } | null;
  blockingJob?: Record<string, unknown> | null;
  expiresInMinutes?: number;
}): Promise<HumanTask> {
  const [row] = await getDb()
    .insert(humanTasks)
    .values({
      kind: args.kind,
      prompt: args.prompt,
      widget: (args.widget ?? null) as object | null,
      context: args.context ?? {},
      entityRef: args.entityRef ?? null,
      blockingJob: args.blockingJob ?? null,
      expiresAt: args.expiresInMinutes ? new Date(Date.now() + args.expiresInMinutes * 60_000) : null,
    })
    .returning();
  await recordEvent({
    entity: { kind: "human_task", id: row!.id },
    type: "created",
    to: "open",
    data: { kind: args.kind },
  });
  await publish({ type: "human_task.created", id: row!.id, kind: args.kind });
  return row!;
}

async function transition(id: string, to: HumanTaskState, patch: Partial<typeof humanTasks.$inferInsert> = {}) {
  const [t] = await getDb().select().from(humanTasks).where(eq(humanTasks.id, id)).limit(1);
  if (!t) throw new Error(`human task ${id} not found`);
  humanTaskMachine.assert(t.status as HumanTaskState, to);
  const [row] = await getDb()
    .update(humanTasks)
    .set({ status: to, ...patch })
    .where(eq(humanTasks.id, id))
    .returning();
  await recordEvent({ entity: { kind: "human_task", id }, type: "transition", from: t.status, to });
  await publish({ type: "human_task.changed", id, status: to });
  return row!;
}

export async function markTaskNotified(id: string) {
  const [t] = await getDb().select().from(humanTasks).where(eq(humanTasks.id, id)).limit(1);
  if (t?.status === "open") return transition(id, "notified", { notifiedAt: new Date() });
  return t;
}

export async function resolveHumanTask(id: string, answer: unknown): Promise<HumanTask> {
  return transition(id, "resolved", { answer: answer as object, resolvedAt: new Date() });
}

export async function getHumanTask(id: string): Promise<HumanTask | null> {
  const [t] = await getDb().select().from(humanTasks).where(eq(humanTasks.id, id)).limit(1);
  return t ?? null;
}

export async function openHumanTasks(): Promise<HumanTask[]> {
  return getDb()
    .select()
    .from(humanTasks)
    .where(inArray(humanTasks.status, ["open", "notified"]));
}

export async function expireOverdueTasks(now = new Date()): Promise<HumanTask[]> {
  const overdue = await getDb()
    .select()
    .from(humanTasks)
    .where(and(inArray(humanTasks.status, ["open", "notified"]), lt(humanTasks.expiresAt, now)));
  const out: HumanTask[] = [];
  for (const t of overdue) out.push(await transition(t.id, "expired"));
  return out;
}

/** Opens a human task and notifies every enabled channel (SPEC §6.6). */
export async function openHumanTask(
  args: Parameters<typeof createHumanTask>[0] & { priority?: "normal" | "high" },
): Promise<HumanTask> {
  const t = await createHumanTask(args);
  const { notify } = await import("./notifications");
  const hint =
    args.kind === "captcha" || args.kind === "login" || args.kind === "checkpoint"
      ? " Finish it in the Headhunter Chrome window on the Mac."
      : "";
  await notify({
    kind: "human_task",
    title: args.prompt.slice(0, 120),
    body: `${args.prompt}${hint}`,
    priority: args.priority ?? "high",
    humanTaskId: t.id,
  });
  return (await markTaskNotified(t.id)) ?? t;
}

/**
 * Resolves a task and resumes whatever it blocked: `{ queue, data }` re-enqueues the job with the answer;
 * `{ agent, runId, toolUseId }` resumes a suspended agent run with the answer as the tool result.
 */
export async function resolveAndResume(id: string, answer: unknown): Promise<HumanTask> {
  const t = await resolveHumanTask(id, answer);
  const b = (t.blockingJob ?? {}) as {
    queue?: string;
    data?: Record<string, unknown>;
    agent?: string;
    runId?: string;
    toolUseId?: string;
  };
  const { enqueue } = await import("../queue");
  if (b.agent && b.runId && b.toolUseId) {
    await enqueue("agent.resume", { agent: b.agent, runId: b.runId, answers: { [b.toolUseId]: answer } });
  } else if (b.queue) {
    await enqueue(b.queue as never, { ...(b.data ?? {}), humanTaskId: id, humanTaskAnswer: answer });
  }
  return t;
}
