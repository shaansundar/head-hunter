import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type {
  AccountInfo,
  HookCallbackMatcher,
  Options,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { createSdkMcpServer, deleteSession, query as sdkQuery, tool as sdkTool } from "@anthropic-ai/claude-agent-sdk";
import { createLogger, dataPaths, type Effort, env } from "@hh/core";
import { agentRuns, eq, getDb, getSetting, notify, setSetting } from "@hh/db";
import { keychain, SECRET_NAMES } from "@hh/integrations";
import { z } from "zod";
import { describeError } from "./errors";
import { emptyTotals, type UsageTotals } from "./pricing";
import type { LoadedPrompt } from "./prompt";
import { assertLiveLlmAllowed } from "./provider";
import type { AgentDefinition, ContentBlockParam, RunOptions, RunResult } from "./runtime";
import { buildFirstUserContent, NUDGE, resolveModel, summarizeContent } from "./runtime";
import { type AgentToolSpec, runTraced, SUBMIT_INSTRUCTIONS, SUBMIT_RESULT, type ToolContext } from "./tools";
import { type RunStatus, RunTrace } from "./tracing";
import { assertLlmNotPaused, pauseLlm, UsageLimitError } from "./usage-limit";

/**
 * The Claude Code provider (ADR 005). Agents run inside the local Claude Code through the Agent SDK, on the owner's
 * claude.ai login, instead of calling the Anthropic API with a key:
 * - isolated from the owner's own Claude Code setup: no settings files (so no user hooks, plugins or CLAUDE.md),
 *   only our MCP server, no built-in tools except WebSearch/WebFetch for research agents, `dontAsk` permissions, an
 *   empty working directory under ~/.headhunter;
 * - agent tools run in-process as an SDK MCP server (`mcp__hh__<name>`), each call traced as before;
 * - agents finish through `submit_result`; `extract()` uses Claude Code's structured output;
 * - ask_user-style tools suspend through the PreToolUse `defer` decision; the answer resumes the persisted session;
 * - a usage-limit rejection pauses model work until the reset time (UsageLimitError) instead of failing.
 * Cost is $0 per run on a subscription; Claude Code's list-price estimate is kept in the trace.
 */

const log = createLogger("claude-code");
const SERVER = "hh";
const mcpName = (tool: string) => `mcp__${SERVER}__${tool}`;
const WEB_TOOLS: Record<string, string> = { web_search: "WebSearch", web_fetch: "WebFetch" };

export const CC_TOOL_NOTE = `

## Tools
Your tools come from the headhunter app (Claude Code names them \`mcp__${SERVER}__<tool>\`). You have no shell or file access.`;
const SUSPEND_NOTE = (names: string[]) =>
  `\nCall ${names.map((n) => `\`${n}\``).join(" or ")} on its own: never in the same turn as another tool call.`;

// ---------------------------------------------------------------------------------------------------------------
// Query injection (tests drive a scripted fake through the same options).

export type ClaudeCodeQuery = (params: {
  prompt: AsyncIterable<SDKUserMessage>;
  options: Options;
}) => AsyncIterable<SDKMessage> & { close?: () => void; accountInfo?: () => Promise<AccountInfo> };

const G = globalThis as unknown as {
  __hhCcQuery?: ClaudeCodeQuery;
  __hhCcSlots?: { active: number; waiters: (() => void)[] };
};

/** Tests inject a fake Claude Code. Pass undefined to restore the real one. */
export function setClaudeCodeQuery(q: ClaudeCodeQuery | undefined): void {
  G.__hhCcQuery = q;
}

function queryFn(): ClaudeCodeQuery {
  if (G.__hhCcQuery) return G.__hhCcQuery;
  assertLiveLlmAllowed();
  return sdkQuery as unknown as ClaudeCodeQuery;
}

/** At most `llm.maxConcurrent` Claude Code processes at once (each holds a few hundred MB). */
async function acquireSlot(): Promise<() => void> {
  const slots = (G.__hhCcSlots ??= { active: 0, waiters: [] });
  let max = 2;
  try {
    max = (await getSetting("llm")).maxConcurrent;
  } catch {
    // defaults
  }
  while (slots.active >= max) await new Promise<void>((r) => slots.waiters.push(r));
  slots.active++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    slots.active--;
    slots.waiters.shift()?.();
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Process environment and options.

/** Variables Claude Code needs; nothing else of the worker's environment (DB URLs, secret overrides) is passed. */
const ENV_ALLOW = new Set([
  "HOME",
  "USER",
  "LOGNAME",
  "PATH",
  "SHELL",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "XDG_CONFIG_HOME",
]);

/**
 * The subprocess environment: an allowlist plus `CLAUDE_*` settings. API-key variables are never passed, so Claude
 * Code always runs on the claude.ai login and never bills an API account. A long-lived token from
 * `claude setup-token` (Keychain `CLAUDE_CODE_OAUTH_TOKEN`) is used when present.
 */
export function claudeCodeEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  const e: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && (ENV_ALLOW.has(k) || k.startsWith("CLAUDE_"))) e[k] = v;
  }
  const token = e.CLAUDE_CODE_OAUTH_TOKEN ?? keychain.get(SECRET_NAMES.claudeCodeOauthToken) ?? undefined;
  if (token) e.CLAUDE_CODE_OAUTH_TOKEN = token;
  e.CLAUDE_AGENT_SDK_CLIENT_APP = "headhunter/0.1";
  return { ...e, ...extra };
}

function workDir(): string {
  const dir = dataPaths.claudeCode();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

interface BaseOptionArgs {
  model: string;
  effort: Effort;
  system: string;
  maxTurns: number;
  maxBudgetUsd?: number;
  signal?: AbortSignal;
  webTools?: string[];
  mcp?: ReturnType<typeof createSdkMcpServer>;
  aliases?: Record<string, string>;
  hooks?: Partial<Record<"PreToolUse", HookCallbackMatcher[]>>;
  outputSchema?: Record<string, unknown>;
  session?: { id: string; resume: boolean } | null;
  stderr: (s: string) => void;
  env?: Record<string, string>;
}

/** Options shared by every headhunter Claude Code session. */
export function sessionOptions(a: BaseOptionArgs): Options {
  const abort = new AbortController();
  if (a.signal) {
    if (a.signal.aborted) abort.abort();
    else a.signal.addEventListener("abort", () => abort.abort(), { once: true });
  }
  const web = a.webTools ?? [];
  return {
    cwd: workDir(),
    env: claudeCodeEnv(a.env),
    settingSources: [],
    strictMcpConfig: true,
    tools: web,
    allowedTools: [...(a.mcp ? [`mcp__${SERVER}__*`] : []), ...web],
    permissionMode: "dontAsk",
    model: a.model,
    effort: a.effort,
    maxTurns: a.maxTurns,
    ...(a.maxBudgetUsd ? { maxBudgetUsd: a.maxBudgetUsd } : {}),
    systemPrompt: a.system,
    ...(a.mcp ? { mcpServers: { [SERVER]: a.mcp } } : {}),
    ...(a.aliases && Object.keys(a.aliases).length ? { toolAliases: a.aliases } : {}),
    ...(a.hooks ? { hooks: a.hooks } : {}),
    ...(a.outputSchema ? { outputFormat: { type: "json_schema", schema: a.outputSchema } } : {}),
    ...(a.session
      ? a.session.resume
        ? { resume: a.session.id, persistSession: true }
        : { sessionId: a.session.id, persistSession: true }
      : { persistSession: false }),
    abortController: abort,
    stderr: a.stderr,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Input stream: the first message, then nudges or nothing; closed once the run has its outcome.

class InputStream implements AsyncIterable<SDKUserMessage> {
  private queue: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private closed = false;

  push(content: string | ContentBlockParam[]): void {
    if (this.closed) return;
    this.queue.push({
      type: "user",
      message: { role: "user", content: content as never },
      parent_tool_use_id: null,
    });
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    while (true) {
      const next = this.queue.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>((r) => {
        this.wake = r;
      });
      this.wake = null;
    }
  }
}

/** Claude Code adds its own cache breakpoints; ours would push a request past the four allowed. */
function stripCacheControl(blocks: ContentBlockParam[]): ContentBlockParam[] {
  return blocks.map((b) => {
    if (!("cache_control" in b)) return b;
    const { cache_control: _drop, ...rest } = b as ContentBlockParam & { cache_control?: unknown };
    return rest as ContentBlockParam;
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Tools as an in-process MCP server.

type Shape = Record<string, z.ZodType>;

function shapeOf(schema: z.ZodType): { shape: Shape; wrapped: boolean } {
  if (schema instanceof z.ZodObject) return { shape: schema.shape as Shape, wrapped: false };
  return { shape: { value: schema }, wrapped: true };
}

interface McpContent {
  type: string;
  [k: string]: unknown;
}

function textResult(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], ...(isError ? { isError: true } : {}) };
}

/** Our tool outputs (a string or Anthropic content blocks) as an MCP CallToolResult. */
export function toCallToolResult(out: unknown) {
  if (typeof out === "string") return textResult(out);
  if (Array.isArray(out)) {
    const content: McpContent[] = out.map((b: Record<string, unknown>) => {
      if (b.type === "text") return { type: "text", text: String(b.text ?? "") };
      const src = b.source as { type?: string; media_type?: string; data?: string } | undefined;
      if (b.type === "image" && src?.type === "base64" && src.data) {
        return { type: "image", data: src.data, mimeType: src.media_type ?? "image/png" };
      }
      return { type: "text", text: JSON.stringify(b) };
    });
    return { content } as { content: { type: "text"; text: string }[] };
  }
  return textResult(JSON.stringify(out ?? null));
}

interface SubmitBox<O> {
  output: O | null;
}

function buildServer<I, O>(
  def: AgentDefinition<I, O>,
  specs: AgentToolSpec[],
  ctx: ToolContext,
  submitted: SubmitBox<O>,
) {
  const tools = specs.map((spec) => {
    const { shape, wrapped } = shapeOf(spec.input);
    return sdkTool(spec.name, spec.description, shape, async (args: Record<string, unknown>) => {
      const parsed = spec.input.safeParse(wrapped ? args.value : args);
      if (!parsed.success) {
        return textResult(JSON.stringify({ INVALID_INPUT: parsed.error.issues.slice(0, 5) }), true);
      }
      if (spec.suspend) {
        return textResult(
          `${spec.name} must be called on its own, with no other tool call in the same turn. Call it again by itself.`,
          true,
        );
      }
      try {
        return toCallToolResult(await runTraced(spec, parsed.data, ctx));
      } catch (err) {
        return textResult(describeError(err), true);
      }
    });
  });
  const out = shapeOf(def.output);
  tools.push(
    sdkTool(
      SUBMIT_RESULT,
      "Submit the final result of this task. Call exactly once, at the end.",
      out.shape,
      async (args: Record<string, unknown>) => {
        const parsed = def.output.safeParse(out.wrapped ? args.value : args);
        if (!parsed.success) {
          await ctx.trace.step("note", "invalid_result", { issues: parsed.error.issues.slice(0, 10) });
          return textResult(`Invalid result: ${parsed.error.message}`, true);
        }
        submitted.output = parsed.data;
        await ctx.trace.step("note", SUBMIT_RESULT, { output: parsed.data });
        return textResult("Result recorded. You are done: end your turn now.");
      },
    ),
  );
  return createSdkMcpServer({ name: SERVER, version: "1.0.0", tools, alwaysLoad: true });
}

/** PreToolUse: suspending tools (ask_user) defer the call so the run can wait for the owner. */
function suspendHooks(specs: AgentToolSpec[]): Partial<Record<"PreToolUse", HookCallbackMatcher[]>> | undefined {
  const suspending = specs.filter((s) => s.suspend);
  if (!suspending.length) return undefined;
  return {
    PreToolUse: [
      {
        matcher: suspending.map((s) => mcpName(s.name)).join("|"),
        hooks: [
          async (input) => {
            const name = String((input as { tool_name?: string }).tool_name ?? "").replace(`mcp__${SERVER}__`, "");
            const spec = suspending.find((s) => s.name === name);
            const raw = (input as { tool_input?: Record<string, unknown> }).tool_input ?? {};
            const parsed = spec ? spec.input.safeParse(shapeOf(spec.input).wrapped ? raw.value : raw) : null;
            if (!parsed?.success) {
              return {
                hookSpecificOutput: {
                  hookEventName: "PreToolUse",
                  permissionDecision: "deny",
                  permissionDecisionReason: `Invalid input: ${parsed?.error.message ?? "unknown tool"}`,
                },
              };
            }
            return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" } };
          },
        ],
      },
    ],
  };
}

function aliasesFor(specs: AgentToolSpec[], web: string[]): Record<string, string> {
  const a: Record<string, string> = { [SUBMIT_RESULT]: mcpName(SUBMIT_RESULT) };
  for (const s of specs) a[s.name] = mcpName(s.name);
  for (const [k, v] of Object.entries(WEB_TOOLS)) if (web.includes(v)) a[k] = v;
  return a;
}

// ---------------------------------------------------------------------------------------------------------------
// Driving one session to an outcome.

type Mode = "agent" | "extract";

interface Outcome<O> {
  status: RunStatus;
  output: O | null;
  error?: string;
  retryable?: boolean;
  deferred?: { id: string; name: string; input: Record<string, unknown> };
  limit?: { retryAt: Date; type: string | null };
}

interface RateInfo {
  status?: string;
  resetsAt?: number;
  rateLimitType?: string;
  utilization?: number;
  unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number; status?: string }>;
}

async function recordUsage(info: RateInfo): Promise<void> {
  const win = (k: string) => {
    const w = info.unifiedWindows?.[k] ?? (info.rateLimitType === k ? info : undefined);
    if (!w) return null;
    return {
      utilization: w.utilization ?? null,
      resetsAt: w.resetsAt ? new Date(w.resetsAt * 1000).toISOString() : null,
      status: w.status ?? null,
    };
  };
  try {
    const prev = await getSetting("claude_usage");
    await setSetting("claude_usage", {
      fiveHour: win("five_hour") ?? prev.fiveHour,
      sevenDay: win("seven_day") ?? prev.sevenDay,
      updatedAt: new Date().toISOString(),
    });
  } catch (err) {
    log.warn({ err }, "could not record Claude usage");
  }
}

const AUTH_ERRORS = new Set(["authentication_failed", "oauth_org_not_allowed", "account_on_hold", "billing_error"]);
const TRANSIENT_ERRORS = new Set(["overloaded", "server_error", "rate_limit"]);
let lastAuthAlert = 0;

async function alertAuth(detail: string) {
  if (Date.now() - lastAuthAlert < 6 * 3600_000) return;
  lastAuthAlert = Date.now();
  await notify({
    kind: "alert",
    title: "Claude Code needs you to sign in",
    body: `Agents could not run: ${detail}. Open a terminal, run \`claude\`, then /login (or \`claude setup-token\` and \`pnpm hh secret:set CLAUDE_CODE_OAUTH_TOKEN\`).`,
    priority: "high",
  }).catch(() => {});
}

function totalsFrom(result: SDKResultMessage): UsageTotals {
  const t = emptyTotals();
  for (const u of Object.values(result.modelUsage ?? {})) {
    t.tokensIn += u.inputTokens ?? 0;
    t.tokensOut += u.outputTokens ?? 0;
    t.cacheRead += u.cacheReadInputTokens ?? 0;
    t.cacheWrite += u.cacheCreationInputTokens ?? 0;
  }
  return t;
}

interface DriveArgs<O> {
  mode: Mode;
  options: Options;
  first: string | ContentBlockParam[];
  trace: RunTrace;
  model: string;
  schema?: z.ZodType<O>;
  submitted?: SubmitBox<O>;
  stderrTail: () => string;
  /** Results to skip before the real one (a resumed session first reports its stale deferred call). */
  skipStopReasons?: string[];
}

async function drive<O>(a: DriveArgs<O>): Promise<{ outcome: Outcome<O>; totals: UsageTotals; sessionId?: string }> {
  const input = new InputStream();
  input.push(a.first);
  const run = queryFn(); // may refuse (test database); before taking a slot
  const release = await acquireSlot();
  const q = run({ prompt: input, options: a.options });
  let outcome: Outcome<O> | null = null;
  let totals = emptyTotals();
  let sessionId: string | undefined;
  let rejected: RateInfo | null = null;
  let refused: string | null = null;
  let assistantError: string | null = null;
  let nudges = 0;
  const t0 = Date.now();
  try {
    for await (const m of q) {
      if (outcome) continue; // drain after the outcome so the session ends cleanly
      if (m.type === "system" && m.subtype === "init") {
        sessionId = m.session_id;
        await a.trace.step("note", "claude_code", {
          session: m.session_id,
          model: m.model,
          tools: m.tools,
          permissionMode: m.permissionMode,
        });
      } else if (m.type === "assistant") {
        if (m.error) assistantError = m.error;
        if (m.parent_tool_use_id) continue;
        await a.trace.step("llm_call", a.model, { content: summarizeContent(m.message.content as never) });
      } else if (m.type === "rate_limit_event") {
        const info = m.rate_limit_info as RateInfo;
        await recordUsage(info);
        if (info.status === "rejected") rejected = info;
      } else if (m.type === "system" && m.subtype === "model_refusal_no_fallback") {
        refused = `refused${m.api_refusal_category ? ` (${m.api_refusal_category})` : ""}`;
      } else if (m.type === "result") {
        if (a.skipStopReasons?.includes(String(m.stop_reason))) continue;
        sessionId = m.session_id;
        totals = totalsFrom(m);
        await a.trace.step(
          "note",
          "claude_code_result",
          {
            subtype: m.subtype,
            stop_reason: m.stop_reason,
            turns: m.num_turns,
            notionalUsd: m.total_cost_usd,
            modelUsage: m.modelUsage,
          },
          { tokens: totals.tokensIn + totals.tokensOut, ms: Date.now() - t0 },
        );
        const sub = m.subtype as string;
        if (rejected) {
          outcome = {
            status: "rate_limited",
            output: null,
            error: "Claude usage limit reached.",
            limit: {
              retryAt: new Date((rejected.resetsAt ?? 0) * 1000 || Date.now() + 3600_000),
              type: rejected.rateLimitType ?? null,
            },
          };
        } else if (a.mode === "agent" && a.submitted?.output != null) {
          outcome = { status: "succeeded", output: a.submitted.output };
        } else if (m.stop_reason === "tool_deferred" && "deferred_tool_use" in m && m.deferred_tool_use) {
          outcome = { status: "suspended", output: null, deferred: m.deferred_tool_use };
        } else if (sub === "error_max_turns") {
          outcome = { status: "max_iterations", output: null, error: `Stopped after ${m.num_turns} turns.` };
        } else if (sub === "error_max_budget_usd") {
          outcome = { status: "budget_exceeded", output: null, error: "Run reached its cost limit." };
        } else if (sub === "error_max_structured_output_retries") {
          outcome = { status: "no_result", output: null, error: "Structured output could not be produced." };
        } else if (refused) {
          outcome = { status: "refused", output: null, error: refused };
        } else if (a.mode === "extract" && sub === "success") {
          const parsed = a.schema!.safeParse((m as { structured_output?: unknown }).structured_output);
          outcome = parsed.success
            ? { status: "succeeded", output: parsed.data }
            : { status: "no_result", output: null, error: "Structured output could not be parsed." };
        } else if (m.is_error || sub !== "success") {
          const detail = assistantError ?? sub;
          if (assistantError && AUTH_ERRORS.has(assistantError)) await alertAuth(assistantError);
          outcome = {
            status: "failed",
            output: null,
            error: `Claude Code: ${detail}${"result" in m && m.result ? ` — ${String(m.result).slice(0, 300)}` : ""}`,
            retryable: !!assistantError && TRANSIENT_ERRORS.has(assistantError),
          };
        } else if (++nudges <= 2) {
          input.push(NUDGE); // ended without submit_result
          continue;
        } else {
          outcome = { status: "no_result", output: null, error: "The agent ended without submitting a result." };
        }
        input.close();
      }
    }
  } catch (err) {
    if (!outcome) {
      const msg = describeError(err);
      const auth = assistantError && AUTH_ERRORS.has(assistantError);
      if (auth) await alertAuth(assistantError!);
      outcome = {
        status: "failed",
        output: null,
        error: `${msg}${a.stderrTail() ? ` (${a.stderrTail()})` : ""}`,
        retryable: !auth && !a.options.abortController?.signal.aborted,
      };
    }
  } finally {
    input.close();
    q.close?.();
    release();
  }
  return {
    outcome: outcome ?? { status: "no_result", output: null, error: "Claude Code ended without a result." },
    totals,
    sessionId,
  };
}

function stderrBuffer() {
  let buf = "";
  return {
    push: (s: string) => {
      buf = (buf + s).slice(-2000);
    },
    tail: () => buf.trim().split("\n").slice(-3).join(" ").slice(0, 400),
  };
}

/** Usage limit: record the pause and surface it as an error the worker turns into a deferred job. */
async function finishRateLimited(trace: RunTrace, o: Outcome<unknown>, totals: UsageTotals): Promise<never> {
  const until = await pauseLlm(o.limit?.retryAt ?? null, o.limit?.type ?? null);
  await trace.finish("rate_limited", { error: o.error, totals });
  throw new UsageLimitError(until, o.limit?.type ?? null);
}

// ---------------------------------------------------------------------------------------------------------------
// Public entry points (called by runAgent / extract / startSuspendable / resumeSuspendable).

function systemFor(prompt: LoadedPrompt, specs: AgentToolSpec[], withSubmit: boolean): string {
  const suspending = specs.filter((s) => s.suspend).map((s) => s.name);
  return `${prompt.text}${withSubmit ? SUBMIT_INSTRUCTIONS : ""}${specs.length || withSubmit ? CC_TOOL_NOTE : ""}${
    suspending.length ? SUSPEND_NOTE(suspending) : ""
  }`;
}

interface AgentSessionArgs<I, O> {
  def: AgentDefinition<I, O>;
  input: I;
  trace: RunTrace;
  ctx: ToolContext;
  model: string;
  effort: Effort;
  opts: RunOptions;
  session: { id: string; resume: boolean } | null;
  first: string | ContentBlockParam[];
  env?: Record<string, string>;
  skipStopReasons?: string[];
}

async function agentSession<I, O>(a: AgentSessionArgs<I, O>) {
  const specs = a.def.tools?.(a.ctx, a.input) ?? [];
  const web = (a.def.serverTools ?? []).map((s) => WEB_TOOLS[s]!).filter(Boolean);
  const submitted: SubmitBox<O> = { output: null };
  const err = stderrBuffer();
  const options = sessionOptions({
    model: a.model,
    effort: a.effort,
    system: systemFor(a.def.prompt, specs, true),
    maxTurns: a.def.limits.maxIterations,
    maxBudgetUsd: a.def.limits.maxCostUsd,
    signal: a.opts.signal,
    webTools: web,
    mcp: buildServer(a.def, specs, a.ctx, submitted),
    aliases: aliasesFor(specs, web),
    hooks: a.session ? suspendHooks(specs) : undefined,
    session: a.session,
    stderr: err.push,
    env: a.env,
  });
  const r = await drive<O>({
    mode: "agent",
    options,
    first: a.first,
    trace: a.trace,
    model: a.model,
    submitted,
    stderrTail: err.tail,
    skipStopReasons: a.skipStopReasons,
  });
  return { ...r, specs };
}

async function firstMessage<I, O>(def: AgentDefinition<I, O>, input: I) {
  const [context, task] = await Promise.all([def.context?.(input) ?? null, def.task(input)]);
  return stripCacheControl(buildFirstUserContent(context, task));
}

function ctxFor(trace: RunTrace, agent: string, dryRun: boolean, opts: RunOptions): ToolContext {
  return { runId: trace.runId, agent, dryRun, trace, entityRef: opts.entityRef, signal: opts.signal };
}

/** runAgent on Claude Code. */
export async function ccRunAgent<I, O>(
  def: AgentDefinition<I, O>,
  input: I,
  opts: RunOptions = {},
): Promise<RunResult<O>> {
  await assertLlmNotPaused();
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
  const ctx = ctxFor(trace, def.name, dryRun, opts);
  let res: Awaited<ReturnType<typeof agentSession<I, O>>>;
  try {
    res = await agentSession({
      def,
      input,
      trace,
      ctx,
      model,
      effort,
      opts,
      session: null,
      first: await firstMessage(def, input),
    });
  } catch (err) {
    const error = describeError(err);
    await trace.finish("failed", { error, totals: emptyTotals() });
    return { runId: trace.runId, status: "failed", output: null, usage: emptyTotals(), costUsd: 0, error };
  }
  const { outcome: o, totals } = res;
  if (o.status === "rate_limited") return finishRateLimited(trace, o, totals);
  const status = o.status === "suspended" ? "failed" : o.status;
  const error = o.status === "suspended" ? "A suspending tool was called outside a suspendable run." : o.error;
  await trace.finish(status, { output: o.output, error, totals });
  return {
    runId: trace.runId,
    status,
    output: o.output,
    usage: totals,
    costUsd: 0,
    error,
    retryable: o.retryable,
  };
}

export interface CcExtractArgs<O> {
  agent: AgentDefinition<unknown, O>["name"];
  prompt: LoadedPrompt;
  schema: z.ZodType<O>;
  context?: string | null;
  content: string | ContentBlockParam[];
  entityRef?: { kind: string; id: string } | null;
  parentRunId?: string | null;
  model?: string;
  effort?: Effort;
  input?: unknown;
}

/** JSON schema for Claude Code's structured output. */
export function outputJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const s = z.toJSONSchema(schema, { unrepresentable: "any" }) as Record<string, unknown>;
  delete s.$schema;
  return s;
}

/** extract() on Claude Code: no tools, structured output. */
export async function ccExtract<O>(args: CcExtractArgs<O>, input: unknown): Promise<RunResult<O>> {
  await assertLlmNotPaused();
  const { model, effort } = await resolveModel(args.agent, { model: args.model, effort: args.effort });
  const trace = await RunTrace.start({
    agent: args.agent,
    model,
    effort,
    promptVersion: args.prompt.version,
    input,
    entityRef: args.entityRef,
    parentRunId: args.parentRunId,
    dryRun: env().HH_DRY_RUN,
  });
  const err = stderrBuffer();
  let driven: Awaited<ReturnType<typeof drive<O>>>;
  try {
    driven = await drive<O>({
      mode: "extract",
      options: sessionOptions({
        model,
        effort,
        system: args.prompt.text,
        maxTurns: 6,
        outputSchema: outputJsonSchema(args.schema as z.ZodType),
        stderr: err.push,
      }),
      first: stripCacheControl(buildFirstUserContent(args.context, args.content)),
      trace,
      model,
      schema: args.schema,
      stderrTail: err.tail,
    });
  } catch (e) {
    const error = describeError(e);
    await trace.finish("failed", { error, totals: emptyTotals() });
    return { runId: trace.runId, status: "failed", output: null, usage: emptyTotals(), costUsd: 0, error };
  }
  const { outcome: o, totals } = driven;
  if (o.status === "rate_limited") return finishRateLimited(trace, o, totals);
  await trace.finish(o.status, { output: o.output, error: o.error, totals });
  return {
    runId: trace.runId,
    status: o.status,
    output: o.output,
    usage: totals,
    costUsd: 0,
    error: o.error,
    retryable: o.retryable,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Suspendable runs (Interviewer, Applicant).

export interface CcSuspendedState {
  provider: "claude_code";
  sessionId: string;
  model: string;
  effort: Effort;
  pending: { toolUseId: string; toolName: string; input: unknown; humanTaskId?: string }[];
  totals: UsageTotals;
}

export interface CcSuspendableResult<O> extends RunResult<O> {
  pending?: CcSuspendedState["pending"];
}

export function isCcState(state: unknown): state is CcSuspendedState {
  return !!state && typeof state === "object" && (state as { provider?: string }).provider === "claude_code";
}

async function settle<I, O>(
  trace: RunTrace,
  ctx: ToolContext,
  state: CcSuspendedState,
  r: Awaited<ReturnType<typeof agentSession<I, O>>>,
): Promise<CcSuspendableResult<O>> {
  const { outcome: o } = r;
  state.totals = r.totals;
  if (o.status === "rate_limited") {
    await trace.saveState(state, "rate_limited");
    return finishRateLimited(trace, o, r.totals);
  }
  if (o.status === "suspended" && o.deferred) {
    const name = o.deferred.name.replace(`mcp__${SERVER}__`, "");
    const spec = r.specs.find((s) => s.name === name && s.suspend);
    const parsed = spec?.input.safeParse(
      shapeOf(spec.input).wrapped ? (o.deferred.input as { value?: unknown }).value : o.deferred.input,
    );
    if (spec?.suspend && parsed?.success) {
      await trace.step("tool_call", spec.name, { input: parsed.data, suspends: true });
      const s = await spec.suspend(parsed.data, { ...ctx, toolUseId: o.deferred.id });
      state.pending = [
        { toolUseId: o.deferred.id, toolName: spec.name, input: parsed.data, humanTaskId: s.humanTaskId },
      ];
      await trace.saveState(state, "suspended");
      return {
        runId: trace.runId,
        status: "suspended",
        output: null,
        usage: state.totals,
        costUsd: 0,
        pending: state.pending,
      };
    }
    o.status = "failed";
    o.error = `Deferred call to ${o.deferred.name} could not be suspended.`;
  }
  state.pending = [];
  await trace.saveState(state, o.status);
  await forgetSession(state.sessionId);
  await trace.finish(o.status, { output: o.output, error: o.error, totals: state.totals });
  return {
    runId: trace.runId,
    status: o.status,
    output: o.output,
    usage: state.totals,
    costUsd: 0,
    error: o.error,
    retryable: o.retryable,
  };
}

export async function ccStartSuspendable<I, O>(
  def: AgentDefinition<I, O>,
  input: I,
  opts: RunOptions = {},
): Promise<CcSuspendableResult<O>> {
  await assertLlmNotPaused();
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
  const ctx = ctxFor(trace, def.name, dryRun, opts);
  const state: CcSuspendedState = {
    provider: "claude_code",
    sessionId: randomUUID(),
    model,
    effort,
    pending: [],
    totals: emptyTotals(),
  };
  await trace.saveState(state, "running");
  const r = await agentSession({
    def,
    input,
    trace,
    ctx,
    model,
    effort,
    opts,
    session: { id: state.sessionId, resume: false },
    first: await firstMessage(def, input),
  });
  return settle(trace, ctx, state, r);
}

/**
 * A finished run's transcript is not needed (the trace has the steps): delete it from ~/.claude/projects so the
 * owner's data does not pile up there. Best effort; tests inject a fake and skip it.
 */
async function forgetSession(sessionId: string): Promise<void> {
  if (G.__hhCcQuery) return;
  await deleteSession(sessionId, { dir: workDir() }).catch((err) => log.debug({ err, sessionId }, "session delete"));
}

const answerText = (a: unknown) => (typeof a === "string" ? a : JSON.stringify(a));

/** Resumes a suspended Claude Code session: the owner's answer arrives as the next message. */
export async function ccResumeSuspendable<I, O>(
  def: AgentDefinition<I, O>,
  runId: string,
  answers: Record<string, unknown>,
  opts: RunOptions = {},
): Promise<CcSuspendableResult<O>> {
  const [row] = await getDb().select().from(agentRuns).where(eq(agentRuns.id, runId)).limit(1);
  if (!row) throw new Error(`run ${runId} not found`);
  if (row.status !== "suspended" && row.status !== "rate_limited") {
    throw new Error(`run ${runId} is ${row.status}, not suspended`);
  }
  const state = row.state as CcSuspendedState;
  const trace = await RunTrace.resume(runId);
  const ctx = ctxFor(trace, def.name, row.dryRun, { ...opts, entityRef: opts.entityRef ?? row.entityRef });
  const answered = state.pending.filter((p) => p.toolUseId in answers);
  for (const p of answered) await trace.step("tool_result", p.toolName, { answer: answers[p.toolUseId] });
  const still = state.pending.filter((p) => !(p.toolUseId in answers));
  if (still.length) {
    state.pending = still;
    await trace.saveState(state, "suspended");
    return { runId, status: "suspended", output: null, usage: state.totals, costUsd: 0, pending: still };
  }
  await assertLlmNotPaused();
  await getDb().update(agentRuns).set({ status: "running" }).where(eq(agentRuns.id, runId));
  const message = answered.length
    ? answered
        .map(
          (p) =>
            `The owner answered your \`${p.toolName}\` call:\n<question>${JSON.stringify(p.input)}</question>\n<answer>${answerText(
              answers[p.toolUseId],
            )}</answer>\nThat call is closed; continue the task with this answer.`,
        )
        .join("\n\n")
    : "Continue the task.";
  const r = await agentSession({
    def,
    input: row.input as I,
    trace,
    ctx,
    model: state.model,
    effort: state.effort,
    opts,
    session: { id: state.sessionId, resume: true },
    first: message,
    // The deferred MCP call cannot re-run in a new process: drop it and deliver the answer as a message instead.
    env: { CLAUDE_CODE_DROP_UNAVAILABLE_DEFERRED_TOOL: "1" },
    skipStopReasons: ["tool_deferred_unavailable"],
  });
  return settle(trace, ctx, state, r);
}

// ---------------------------------------------------------------------------------------------------------------
// Doctor: login and plan, without a model call.

export async function claudeCodeAccount(timeoutMs = 30_000): Promise<AccountInfo & { error?: string }> {
  const input = new InputStream();
  const err = stderrBuffer();
  const q = queryFn()({
    prompt: input,
    options: sessionOptions({
      model: "claude-haiku-5-5",
      effort: "low",
      system: "",
      maxTurns: 1,
      stderr: err.push,
    }),
  });
  try {
    const info = await Promise.race([
      q.accountInfo?.() ?? Promise.reject(new Error("accountInfo unavailable")),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timed out")), timeoutMs)),
    ]);
    return info;
  } catch (e) {
    return { error: `${describeError(e)}${err.tail() ? ` (${err.tail()})` : ""}` };
  } finally {
    input.close();
    q.close?.();
  }
}
