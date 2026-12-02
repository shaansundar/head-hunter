import type * as B from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { env } from "@hh/core";
import { agentRuns, eq, getDb } from "@hh/db";
import { checkDailyBudget } from "./budget";
import { ccResumeSuspendable, ccStartSuspendable, isCcState } from "./claude-code";
import { getAnthropic } from "./client";
import { BudgetExceededError, describeError, isRetryable } from "./errors";
import { addUsage, emptyTotals, type UsageTotals } from "./pricing";
import { llmProvider } from "./provider";
import {
  type AgentDefinition,
  buildFirstUserContent,
  buildSystem,
  type ContentBlockParam,
  NUDGE,
  type RunOptions,
  type RunResult,
  requestExtras,
  resolveModel,
  summarizeContent,
} from "./runtime";
import {
  type AgentToolSpec,
  runTraced,
  SUBMIT_RESULT,
  serverTool,
  submitResultParam,
  type ToolContext,
  toToolParam,
} from "./tools";
import { type RunStatus, RunTrace } from "./tracing";

/**
 * Persisted state of a suspendable run. `messages` is append-only: assistant turns are stored verbatim
 * (thinking blocks included) and never edited.
 */
export interface SuspendedState {
  model: string;
  effort: string;
  messages: B.BetaMessageParam[];
  /** Results already computed for the current assistant turn (non-suspending tools). */
  partialResults: B.BetaToolResultBlockParam[];
  /** Tool calls waiting for a human answer. */
  pending: { toolUseId: string; toolName: string; input: unknown; humanTaskId?: string }[];
  iterations: number;
  nudges: number;
  totals: UsageTotals;
}

export interface SuspendableResult<O> extends RunResult<O> {
  pending?: { toolUseId: string; toolName: string; input: unknown; humanTaskId?: string }[];
}

function ctxFor(trace: RunTrace, agent: string, dryRun: boolean, opts: RunOptions): ToolContext {
  return { runId: trace.runId, agent, dryRun, trace, entityRef: opts.entityRef, signal: opts.signal };
}

/** Starts a run that may suspend on ask_user-style tools (Interviewer, Applicant). */
export async function startSuspendable<I, O>(
  def: AgentDefinition<I, O>,
  input: I,
  opts: RunOptions = {},
): Promise<SuspendableResult<O>> {
  if ((await llmProvider()) === "claude_code") return ccStartSuspendable(def, input, opts);
  const { model, effort } = await resolveModel(def.name, opts);
  const dryRun = opts.dryRun ?? env().HH_DRY_RUN;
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
  const [context, task] = await Promise.all([def.context?.(input) ?? null, def.task(input)]);
  const state: SuspendedState = {
    model,
    effort,
    messages: [{ role: "user", content: buildFirstUserContent(context, task, def.cacheTtl) }],
    partialResults: [],
    pending: [],
    iterations: 0,
    nudges: 0,
    totals: emptyTotals(),
  };
  return loop(def, input, state, trace, ctxFor(trace, def.name, dryRun, opts), opts);
}

/** Resumes a suspended run with answers keyed by tool_use id. */
export async function resumeSuspendable<I, O>(
  def: AgentDefinition<I, O>,
  runId: string,
  answers: Record<string, unknown>,
  opts: RunOptions = {},
): Promise<SuspendableResult<O>> {
  const [row] = await getDb().select().from(agentRuns).where(eq(agentRuns.id, runId)).limit(1);
  if (!row) throw new Error(`run ${runId} not found`);
  // A run resumes on the provider that started it (its state belongs to that provider).
  if (isCcState(row.state)) return ccResumeSuspendable(def, runId, answers, opts);
  if (row.status !== "suspended") throw new Error(`run ${runId} is ${row.status}, not suspended`);
  const state = row.state as SuspendedState;
  const trace = await RunTrace.resume(runId);
  const ctx = ctxFor(trace, def.name, row.dryRun, { ...opts, entityRef: opts.entityRef ?? row.entityRef });
  const stillPending: SuspendedState["pending"] = [];
  for (const p of state.pending) {
    if (p.toolUseId in answers) {
      const answer = answers[p.toolUseId];
      state.partialResults.push({
        type: "tool_result",
        tool_use_id: p.toolUseId,
        content: typeof answer === "string" ? answer : JSON.stringify(answer),
      });
      await trace.step("tool_result", p.toolName, { answer });
    } else {
      stillPending.push(p);
    }
  }
  state.pending = stillPending;
  if (stillPending.length > 0) {
    await trace.saveState(state);
    return {
      runId,
      status: "suspended",
      output: null,
      usage: state.totals,
      costUsd: state.totals.costUsd,
      pending: stillPending,
    };
  }
  state.messages.push({ role: "user", content: state.partialResults });
  state.partialResults = [];
  await getDb().update(agentRuns).set({ status: "running" }).where(eq(agentRuns.id, runId));
  return loop(def, row.input as I, state, trace, ctx, opts);
}

async function loop<I, O>(
  def: AgentDefinition<I, O>,
  input: I,
  state: SuspendedState,
  trace: RunTrace,
  ctx: ToolContext,
  opts: RunOptions,
): Promise<SuspendableResult<O>> {
  const specs = def.tools?.(ctx, input) ?? [];
  const byName = new Map<string, AgentToolSpec>(specs.map((s) => [s.name, s]));
  const tools: B.BetaToolUnion[] = [
    ...specs.map(toToolParam),
    ...(def.serverTools ?? []).map((s) => serverTool(s)),
    submitResultParam(def.output),
  ];
  const system = await buildSystem(def.prompt);
  const { betas, extra } = requestExtras(state.model, state.effort as never, def.contextEditing);
  let status: RunStatus = "running";
  let output: O | null = null;
  let error: string | undefined;
  let retryable = false;

  try {
    while (status === "running") {
      if (state.iterations >= def.limits.maxIterations) {
        status = "max_iterations";
        error = `Stopped after ${state.iterations} iterations.`;
        break;
      }
      await checkDailyBudget(def.name, { critical: def.critical, maxDailyUsd: def.limits.maxDailyUsd });
      const t0 = Date.now();
      const params = {
        model: state.model,
        max_tokens: def.maxTokens ?? 16_000,
        system,
        tools,
        messages: state.messages,
        ...(betas.length ? { betas } : {}),
        ...extra,
      } as unknown as B.MessageCreateParamsNonStreaming;
      const client = getAnthropic();
      const message: B.BetaMessage = def.stream
        ? await client.beta.messages.stream(params as never, { signal: opts.signal }).finalMessage()
        : await client.beta.messages.create(params, { signal: opts.signal });
      state.iterations++;
      const cost = addUsage(state.totals, state.model, message.usage);
      await trace.step(
        "llm_call",
        state.model,
        { stop_reason: message.stop_reason, usage: message.usage, content: summarizeContent(message.content) },
        { tokens: message.usage.input_tokens + message.usage.output_tokens, costUsd: cost, ms: Date.now() - t0 },
      );
      await trace.totals(state.totals);

      if (message.stop_reason === "refusal") {
        status = "refused";
        error = "refused";
        break;
      }
      // Append the assistant turn verbatim (append-only history).
      state.messages.push({ role: "assistant", content: message.content as unknown as ContentBlockParam[] });
      if (message.stop_reason === "pause_turn") continue;

      const toolUses = message.content.filter((b): b is B.BetaToolUseBlock => b.type === "tool_use");
      const submit = toolUses.find((t) => t.name === SUBMIT_RESULT);
      if (submit) {
        const parsed = def.output.safeParse(submit.input);
        if (parsed.success) {
          output = parsed.data;
          status = "succeeded";
          await trace.step("note", SUBMIT_RESULT, { output: parsed.data });
          break;
        }
      }
      if (state.totals.costUsd >= def.limits.maxCostUsd) {
        status = "budget_exceeded";
        error = `Run cost $${state.totals.costUsd.toFixed(3)} reached the $${def.limits.maxCostUsd} limit.`;
        break;
      }
      if (message.stop_reason === "max_tokens") {
        status = "failed";
        error = "Response hit max_tokens.";
        break;
      }
      if (toolUses.length === 0) {
        if (++state.nudges > 2) {
          status = "no_result";
          error = "The agent ended without submitting a result.";
          break;
        }
        state.messages.push({ role: "user", content: NUDGE });
        continue;
      }

      const results: B.BetaToolResultBlockParam[] = [];
      for (const tu of toolUses) {
        if (tu.name === SUBMIT_RESULT) {
          const parsed = def.output.safeParse(tu.input);
          results.push({
            type: "tool_result",
            tool_use_id: tu.id,
            is_error: true,
            content: parsed.success ? "Call submit_result alone." : `Invalid result: ${parsed.error.message}`,
          });
          continue;
        }
        const spec = byName.get(tu.name);
        if (!spec) {
          results.push({ type: "tool_result", tool_use_id: tu.id, is_error: true, content: `Unknown tool ${tu.name}` });
          continue;
        }
        const parsed = spec.input.safeParse(tu.input);
        if (!parsed.success) {
          results.push({
            type: "tool_result",
            tool_use_id: tu.id,
            is_error: true,
            content: JSON.stringify({ INVALID_INPUT: parsed.error.issues.slice(0, 5) }),
          });
          continue;
        }
        if (spec.suspend) {
          await trace.step("tool_call", spec.name, { input: parsed.data, suspends: true });
          const s = await spec.suspend(parsed.data, { ...ctx, toolUseId: tu.id });
          state.pending.push({ toolUseId: tu.id, toolName: tu.name, input: parsed.data, humanTaskId: s.humanTaskId });
          continue;
        }
        try {
          const content = await runTraced(spec, parsed.data, ctx);
          results.push({
            type: "tool_result",
            tool_use_id: tu.id,
            content: content as B.BetaToolResultBlockParam["content"],
          });
        } catch (err) {
          results.push({ type: "tool_result", tool_use_id: tu.id, is_error: true, content: describeError(err) });
        }
      }
      if (state.pending.length > 0) {
        state.partialResults = results;
        await trace.saveState(state, "suspended");
        return {
          runId: trace.runId,
          status: "suspended",
          output: null,
          usage: state.totals,
          costUsd: state.totals.costUsd,
          pending: state.pending,
        };
      }
      state.messages.push({ role: "user", content: results });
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
  await trace.saveState(state, status);
  await trace.finish(status, { output, error, totals: state.totals });
  return { runId: trace.runId, status, output, usage: state.totals, costUsd: state.totals.costUsd, error, retryable };
}
