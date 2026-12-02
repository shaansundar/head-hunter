import type Anthropic from "@anthropic-ai/sdk";
import { agentRuns, eq, getDb, inArray, llmBatches, publish } from "@hh/db";
import { getAnthropic } from "./client";
import { usageToCost } from "./pricing";

export type BatchRequest = Anthropic.Messages.Batches.BatchCreateParams.Request;
export type BatchResultEntry = Anthropic.Messages.Batches.MessageBatchIndividualResponse;

export interface BatchHandler {
  /** Agent name recorded on agent_runs for each result (for spend accounting). */
  agent: string;
  promptVersion?: string;
  /** Called once per result, keyed by custom_id (never by position). */
  onResult: (customId: string, entry: BatchResultEntry, runId: string) => Promise<void>;
}

const handlers = new Map<string, BatchHandler>();

export function registerBatchHandler(purpose: string, handler: BatchHandler): void {
  handlers.set(purpose, handler);
}

/** Submits a Message Batch (50% price). Batch requests cannot carry `fallbacks` or `stream`. */
export async function submitBatch(purpose: string, requests: BatchRequest[], meta: Record<string, unknown> = {}) {
  if (requests.length === 0) return null;
  const batch = await getAnthropic().messages.batches.create({ requests });
  const [row] = await getDb()
    .insert(llmBatches)
    .values({
      anthropicBatchId: batch.id,
      purpose,
      status: batch.processing_status,
      requestCount: requests.length,
      meta,
    })
    .returning();
  await publish({ type: "batch.submitted", purpose, count: requests.length });
  return row!;
}

/** Polls open batches; for ended ones, streams results to the purpose handler and records cost per result. */
export async function pollBatches(): Promise<{ checked: number; ended: number; results: number }> {
  const open = await getDb()
    .select()
    .from(llmBatches)
    .where(inArray(llmBatches.status, ["in_progress", "canceling"]));
  let ended = 0;
  let results = 0;
  for (const b of open) {
    const remote = await getAnthropic().messages.batches.retrieve(b.anthropicBatchId);
    if (remote.processing_status !== "ended") continue;
    const handler = handlers.get(b.purpose);
    for await (const entry of await getAnthropic().messages.batches.results(b.anthropicBatchId)) {
      results++;
      let runId = "";
      if (entry.result.type === "succeeded") {
        const msg = entry.result.message;
        const cost = usageToCost(msg.model, msg.usage, { batch: true });
        const [run] = await getDb()
          .insert(agentRuns)
          .values({
            agent: handler?.agent ?? b.purpose,
            promptVersion: handler?.promptVersion ?? null,
            model: msg.model,
            effort: "batch",
            status: msg.stop_reason === "refusal" ? "refused" : "succeeded",
            input: { batch: b.anthropicBatchId, customId: entry.custom_id },
            tokensIn: msg.usage.input_tokens,
            tokensOut: msg.usage.output_tokens,
            cacheRead: msg.usage.cache_read_input_tokens ?? 0,
            cacheWrite: msg.usage.cache_creation_input_tokens ?? 0,
            costUsd: cost,
            endedAt: new Date(),
          })
          .returning({ id: agentRuns.id });
        runId = run!.id;
      }
      if (handler) await handler.onResult(entry.custom_id, entry, runId);
    }
    await getDb().update(llmBatches).set({ status: "ended", endedAt: new Date() }).where(eq(llmBatches.id, b.id));
    ended++;
    await publish({ type: "batch.ended", purpose: b.purpose, count: b.requestCount });
  }
  return { checked: open.length, ended, results };
}
