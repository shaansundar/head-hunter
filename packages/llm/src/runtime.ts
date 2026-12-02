import type Anthropic from "@anthropic-ai/sdk";
import type { BetaMessageStream } from "@anthropic-ai/sdk/lib/BetaMessageStream";
import type * as B from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { type AgentName, DEFAULT_AGENT_CONFIG, type Effort, env } from "@hh/core";
import { getSetting } from "@hh/db";
import type { z } from "zod";
import { checkDailyBudget } from "./budget";
import { ccRunAgent } from "./claude-code";
import { getAnthropic } from "./client";
import { BudgetExceededError, describeError, isRetryable } from "./errors";
import { addUsage, emptyTotals, type UsageTotals } from "./pricing";
import type { LoadedPrompt } from "./prompt";
import { llmProvider } from "./provider";
import {
  type AgentToolSpec,
  type ServerToolName,
  SUBMIT_INSTRUCTIONS,
  SUBMIT_RESULT,
  serverTool,
  submitResultTool,
  type ToolContext,
  toRunnable,
} from "./tools";
import { type RunStatus, RunTrace } from "./tracing";

export type ContentBlockParam = B.BetaContentBlockParam;

export const FALLBACK_BETA = "server-side-fallback-2026-07-01";
export const CONTEXT_MANAGEMENT_BETA = "context-management-2025-06-27";

export interface AgentLimits {
  maxIterations: number;
  maxCostUsd: number;
  maxDailyUsd?: number;
}

export interface AgentDefinition<I, O> {
  name: AgentName;
  prompt: LoadedPrompt;
  output: z.ZodType<O>;
  tools?: (ctx: ToolContext, input: I) => AgentToolSpec<any>[];
  serverTools?: ServerToolName[];
  limits: AgentLimits;
  maxTokens?: number;
  /** Stream responses (use for large max_tokens). */
  stream?: boolean;
  /** Clear old tool results server-side (clear_tool_uses_20250919) in long loops. */
  contextEditing?: boolean;
  /** Critical agents (applying approved items) keep running past the daily Claude cap. */
  critical?: boolean;
  /** Rarely-changing candidate context, cached at breakpoint 2. */
  context?: (input: I) => Promise<string | null>;
  /** Task content, uncached. */
  task: (input: I) => Promise<string | ContentBlockParam[]>;
  cacheTtl?: "5m" | "1h";
}

export function defineAgent<I, O>(def: AgentDefinition<I, O>): AgentDefinition<I, O> {
  return def;
}

export interface RunOptions {
  entityRef?: { kind: string; id: string } | null;
  parentRunId?: string | null;
  dryRun?: boolean;
  signal?: AbortSignal;
  /** Override model/effort (otherwise Settings → Models, then defaults). */
  model?: string;
  effort?: Effort;
}

export interface RunResult<O> {
  runId: string;
  status: RunStatus;
  output: O | null;
  usage: UsageTotals;
  costUsd: number;
  error?: string;
  retryable?: boolean;
}

export async function resolveModel(name: AgentName, opts: { model?: string; effort?: Effort } = {}) {
  let cfg = DEFAULT_AGENT_CONFIG[name] ?? { model: "claude-opus-5-5", effort: "medium" as Effort };
  try {
    const agents = await getSetting("agents");
    cfg = agents[name] ?? cfg;
  } catch {
    // settings unavailable: defaults
  }
  return { model: opts.model ?? cfg.model, effort: (opts.effort ?? cfg.effort) as Effort };
}

/** Server-side refusal fallbacks are not available on every model (none for Haiku). */
export function supportsFallback(model: string): boolean {
  return !model.includes("haiku");
}

export async function buildSystem(prompt: LoadedPrompt, withSubmit = true): Promise<B.BetaTextBlockParam[]> {
  return [
    {
      type: "text",
      text: withSubmit ? prompt.text + SUBMIT_INSTRUCTIONS : prompt.text,
      cache_control: { type: "ephemeral" },
    },
  ];
}

/** Breakpoint 2: the candidate-context block, then the uncached task content. */
export function buildFirstUserContent(
  context: string | null | undefined,
  task: string | ContentBlockParam[],
  ttl?: "5m" | "1h",
): ContentBlockParam[] {
  const blocks: ContentBlockParam[] = [];
  if (context) {
    blocks.push({
      type: "text",
      text: `<candidate_context>\n${context}\n</candidate_context>`,
      cache_control: ttl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" },
    });
  }
  if (typeof task === "string") blocks.push({ type: "text", text: task });
  else blocks.push(...task);
  return blocks;
}

export function requestExtras(model: string, effort: Effort, contextEditing?: boolean) {
  const betas: string[] = [];
  const extra: Record<string, unknown> = { output_config: { effort } };
  if (supportsFallback(model)) {
    betas.push(FALLBACK_BETA);
    extra.fallbacks = "default";
  }
  if (contextEditing) {
    betas.push(CONTEXT_MANAGEMENT_BETA);
    extra.context_management = {
      edits: [
        {
          type: "clear_tool_uses_20250919",
          trigger: { type: "input_tokens", value: 60_000 },
          keep: { type: "tool_uses", value: 4 },
          exclude_tools: [SUBMIT_RESULT, "ask_user"],
          clear_tool_inputs: false,
        },
      ],
    };
  }
  return { betas, extra };
}

export function summarizeContent(content: B.BetaContentBlock[]): unknown[] {
  return content.map((b) => {
    switch (b.type) {
      case "text":
        return { type: "text", text: b.text };
      case "tool_use":
        return { type: "tool_use", name: b.name, input: b.input, id: b.id };
      case "server_tool_use":
        // Web searches and fetches: the query or URL shows what the agent is looking at (ADR 010).
        return { type: "server_tool_use", name: b.name, input: b.input };
      case "thinking":
        return { type: "thinking", chars: b.thinking.length };
      default:
        return { type: b.type };
    }
  });
}

export const NUDGE = `You ended your turn without calling \`${SUBMIT_RESULT}\`. Call \`${SUBMIT_RESULT}\` now with the final result.`;

/**
 * Runs an agent on the configured provider (ADR 005): Claude Code by default, or the Anthropic API. Every LLM call
 * and tool call is traced; the result arrives through the submit_result tool. On Claude Code a usage-limit
 * rejection throws UsageLimitError (the worker re-schedules the job for the reset time).
 */
export async function runAgent<I, O>(
  def: AgentDefinition<I, O>,
  input: I,
  opts: RunOptions = {},
): Promise<RunResult<O>> {
  if ((await llmProvider()) === "claude_code") return ccRunAgent(def, input, opts);
  return apiRunAgent(def, input, opts);
}

/**
 * The API provider: the SDK tool runner. Budgets are enforced before each call; refusals end the run with status
 * `refused`; the result arrives through the strict submit_result tool.
 */
export async function apiRunAgent<I, O>(
  def: AgentDefinition<I, O>,
  input: I,
  opts: RunOptions = {},
): Promise<RunResult<O>> {
  const { model, effort } = await resolveModel(def.name, opts);
  const dryRun = opts.dryRun ?? env().HH_DRY_RUN;
  const totals = emptyTotals();
  const trace = await RunTrace.start({
    agent: def.name,
    model,
    effort,
    promptVersion: def.prompt.version,
    input,
    entityRef: opts.entityRef,
    parentRunId: opts.parentRunId,
    dryRun,
  });
  const ctx: ToolContext = {
    runId: trace.runId,
    agent: def.name,
    dryRun,
    trace,
    entityRef: opts.entityRef,
    signal: opts.signal,
  };
  let status: RunStatus = "running";
  let output: O | null = null;
  let error: string | undefined;
  let retryable = false;

  try {
    await checkDailyBudget(def.name, { critical: def.critical, maxDailyUsd: def.limits.maxDailyUsd });
    const [context, task] = await Promise.all([def.context?.(input) ?? null, def.task(input)]);
    const tools = [
      ...(def.tools?.(ctx, input) ?? []).map((t) => toRunnable(t, ctx)),
      ...(def.serverTools ?? []).map((s) => serverTool(s)),
      submitResultTool(def.output),
    ];
    const { betas, extra } = requestExtras(model, effort, def.contextEditing);
    const params = {
      model,
      max_tokens: def.maxTokens ?? 16_000,
      system: await buildSystem(def.prompt),
      tools,
      messages: [{ role: "user" as const, content: buildFirstUserContent(context, task, def.cacheTtl) }],
      max_iterations: def.limits.maxIterations,
      // Stateless requests: no server-side message thread (beta, not on every account). We keep the history.
      thread: false,
      ...(betas.length ? { betas } : {}),
      ...(def.stream ? { stream: true as const } : {}),
      ...extra,
    } as unknown as Parameters<Anthropic["beta"]["messages"]["toolRunner"]>[0];

    const runner = getAnthropic().beta.messages.toolRunner(params, { signal: opts.signal });
    let iterations = 0;
    let nudges = 0;
    let t0 = Date.now();
    for await (const item of runner) {
      const message: B.BetaMessage = def.stream
        ? await (item as unknown as BetaMessageStream).finalMessage()
        : (item as unknown as B.BetaMessage);
      iterations++;
      const cost = addUsage(totals, model, message.usage);
      await trace.step(
        "llm_call",
        model,
        { stop_reason: message.stop_reason, usage: message.usage, content: summarizeContent(message.content) },
        {
          tokens: (message.usage.input_tokens ?? 0) + (message.usage.output_tokens ?? 0),
          costUsd: cost,
          ms: Date.now() - t0,
        },
      );
      await trace.totals(totals);

      if (message.stop_reason === "refusal") {
        status = "refused";
        const details = (message as unknown as { stop_details?: { category?: string; explanation?: string } })
          .stop_details;
        error = `refused${details?.category ? ` (${details.category})` : ""}${details?.explanation ? `: ${details.explanation}` : ""}`;
        break;
      }
      const submit = message.content.find(
        (b): b is B.BetaToolUseBlock => b.type === "tool_use" && b.name === SUBMIT_RESULT,
      );
      if (submit) {
        const parsed = def.output.safeParse(submit.input);
        if (parsed.success) {
          output = parsed.data;
          status = "succeeded";
          await trace.step("note", SUBMIT_RESULT, { output: parsed.data });
          break;
        }
        await trace.step("note", "invalid_result", { issues: parsed.error.issues.slice(0, 10) });
      }
      if (totals.costUsd >= def.limits.maxCostUsd) {
        status = "budget_exceeded";
        error = `Run cost $${totals.costUsd.toFixed(3)} reached the $${def.limits.maxCostUsd} limit.`;
        break;
      }
      if (message.stop_reason === "max_tokens") {
        status = "failed";
        error = "Response hit max_tokens.";
        break;
      }
      if (!submit && message.stop_reason === "end_turn") {
        if (++nudges > 2) {
          status = "no_result";
          error = "The agent ended without submitting a result.";
          break;
        }
        runner.setMessagesParams((p) => ({
          ...p,
          messages: [
            ...p.messages,
            { role: "assistant", content: message.content as unknown as ContentBlockParam[] },
            { role: "user", content: NUDGE },
          ],
        }));
      }
      await checkDailyBudget(def.name, { critical: def.critical, maxDailyUsd: def.limits.maxDailyUsd });
      t0 = Date.now();
    }
    if (status === "running") {
      status = iterations >= def.limits.maxIterations ? "max_iterations" : "no_result";
      error ??= status === "max_iterations" ? `Stopped after ${iterations} iterations.` : "No result.";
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
