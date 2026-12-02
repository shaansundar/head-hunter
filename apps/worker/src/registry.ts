import type { QueueName } from "@hh/core";
import { enqueue } from "@hh/db";
import { isUsageLimitError } from "@hh/llm";
import type { Job } from "pg-boss";
import type { WorkerContext } from "./context";

export type Handler<T = any> = (data: T, ctx: WorkerContext, job: Job<T>) => Promise<unknown>;

const handlers = new Map<QueueName, Handler>();

export function register<T>(queue: QueueName, handler: Handler<T>): void {
  handlers.set(queue, handler as Handler);
}

export function registered(): Map<QueueName, Handler> {
  return handlers;
}

/**
 * Runs one job. A Claude usage limit (ADR 005) is not a failure: the same job is sent again to start at the
 * reset time and this one completes, so pg-boss spends no retries and nothing is dropped.
 */
export async function runJob(
  queue: QueueName,
  handler: Handler,
  job: Job<unknown>,
  ctx: WorkerContext,
  send: typeof enqueue = enqueue,
): Promise<unknown> {
  try {
    return await handler(job.data, ctx, job);
  } catch (err) {
    if (!isUsageLimitError(err)) throw err;
    const startAfter = new Date(err.retryAt.getTime() + 60_000);
    const next = await send(queue, (job.data ?? {}) as object, { startAfter });
    ctx.log.warn({ queue, jobId: job.id, next, startAfter }, "Claude usage limit: job deferred to the reset");
    return { deferredUntil: startAfter.toISOString(), next };
  }
}
