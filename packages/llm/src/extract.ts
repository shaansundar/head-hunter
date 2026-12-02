import type Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { type AgentName, type Effort, env } from "@hh/core";
import type { z } from "zod";
import { checkDailyBudget } from "./budget";
import { ccExtract } from "./claude-code";
import { getAnthropic } from "./client";
import { BudgetExceededError, describeError, isRetryable } from "./errors";
import { addUsage, emptyTotals } from "./pricing";
import type { LoadedPrompt } from "./prompt";
import { llmProvider } from "./provider";
import {
  buildFirstUserContent,
  buildSystem,
  type ContentBlockParam,
  type RunResult,
  requestExtras,
  resolveModel,
  summarizeContent,
} from "./runtime";
import { type RunStatus, RunTrace } from "./tracing";

export interface ExtractArgs<O> {
  agent: AgentName;
  prompt: LoadedPrompt;
  schema: z.ZodType<O>;
  context?: string | null;
  content: string | ContentBlockParam[];
  entityRef?: { kind: string; id: string } | null;
  parentRunId?: string | null;
  maxTokens?: number;
  model?: string;
  effort?: Effort;
  input?: unknown;
}

/**
 * Tool-less structured extraction, traced as a one-step agent run. Claude Code: structured output. API:
 * `client.beta.messages.parse` with a zod output format; a null `parsed_output` becomes status `no_result`.
 */
export async function extract<O>(args: ExtractArgs<O>): Promise<RunResult<O>> {
  if ((await llmProvider()) === "claude_code") {
    return ccExtract(
      args,
      args.input ?? (typeof args.content === "string" ? args.content : summarizeBlocks(args.content)),
    );
  }
  const { model, effort } = await resolveModel(args.agent, { model: args.model, effort: args.effort });
  const totals = emptyTotals();
  const trace = await RunTrace.start({
    agent: args.agent,
    model,
    effort,
    promptVersion: args.prompt.version,
    input: args.input ?? (typeof args.content === "string" ? args.content : summarizeBlocks(args.content)),
    entityRef: args.entityRef,
    parentRunId: args.parentRunId,
    dryRun: env().HH_DRY_RUN,
  });
  let status: RunStatus = "running";
  let output: O | null = null;
  let error: string | undefined;
  let retryable = false;
  try {
    await checkDailyBudget(args.agent);
    const { betas, extra } = requestExtras(model, effort);
    const t0 = Date.now();
    const params = {
      model,
      max_tokens: args.maxTokens ?? 16_000,
      system: await buildSystem(args.prompt, false),
      messages: [{ role: "user" as const, content: buildFirstUserContent(args.context, args.content) }],
      ...(betas.length ? { betas } : {}),
      ...extra,
      output_config: { effort, format: betaZodOutputFormat(args.schema as z.ZodType) },
    };
    const res = await getAnthropic().beta.messages.parse(
      params as unknown as Parameters<Anthropic["beta"]["messages"]["parse"]>[0],
    );
    const cost = addUsage(totals, model, res.usage);
    await trace.step(
      "llm_call",
      model,
      { stop_reason: res.stop_reason, usage: res.usage, content: summarizeContent(res.content) },
      { tokens: res.usage.input_tokens + res.usage.output_tokens, costUsd: cost, ms: Date.now() - t0 },
    );
    if (res.stop_reason === "refusal") {
      status = "refused";
      error = "refused";
    } else if (res.parsed_output == null) {
      status = res.stop_reason === "max_tokens" ? "failed" : "no_result";
      error = res.stop_reason === "max_tokens" ? "Response hit max_tokens." : "Structured output could not be parsed.";
    } else {
      output = res.parsed_output as O;
      status = "succeeded";
    }
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      status = "budget_exceeded";
      error = err.message;
    } else {
      status = "failed";
      error = describeError(err);
      retryable = isRetryable(err);
    }
  }
  await trace.finish(status, { output, error, totals });
  return { runId: trace.runId, status, output, usage: totals, costUsd: totals.costUsd, error, retryable };
}

function summarizeBlocks(blocks: ContentBlockParam[]) {
  return blocks.map((b) => (b.type === "text" ? { type: "text", text: b.text } : { type: b.type }));
}
