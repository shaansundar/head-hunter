import { randomUUID } from "node:crypto";
import type { HookCallbackMatcher, Options, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ClaudeCodeQuery } from "../claude-code";

/**
 * A scripted stand-in for Claude Code (the Agent SDK's `query`). It honours the parts of the contract headhunter
 * relies on, so the provider is tested end to end without a login or quota:
 * - our in-process MCP server is connected through a real MCP client, so tool schemas and handlers really run;
 * - PreToolUse hooks run, and `defer` ends the turn with `deferred_tool_use` (single tool call only, as in Claude Code);
 * - persisted sessions resume; a resumed deferred MCP call is reported `tool_deferred_unavailable`, then dropped when
 *   CLAUDE_CODE_DROP_UNAVAILABLE_DEFERRED_TOOL=1 and the prompt is processed;
 * - structured output, nudges (several user messages), refusals and usage-limit rejections.
 *
 * Replies are routed by a heading of the system prompt, like MockAnthropic.route.
 */
export type FakeAction =
  | { tools: { name: string; input: unknown }[]; text?: string }
  | { structured: unknown }
  | { text: string }
  | { rateLimited: { resetsAt: Date; type?: string } }
  | { refuse: { category?: string } }
  | { error: "authentication_failed" | "overloaded" | "server_error" | "invalid_request" };

export interface FakeRequest {
  options: Options;
  /** Text of the latest user message (task, nudge or resume answer). */
  userText: string;
  /** Tool results the model saw in this turn so far. */
  toolResults: { name: string; isError: boolean; text: string }[];
}

export type FakeReply = FakeAction | ((req: FakeRequest) => FakeAction | Promise<FakeAction>);

interface Session {
  pendingDeferred: { id: string; name: string; input: Record<string, unknown> } | null;
}

let counter = 0;
const id = (p: string) => `${p}_fake_${(++counter).toString().padStart(5, "0")}`;
const USAGE = { input_tokens: 120, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((b) => (b?.type === "text" ? String(b.text) : "")).join("\n");
  return "";
}

export class FakeClaudeCode {
  readonly calls: { options: Options; prompts: string[] }[] = [];
  readonly sessions = new Map<string, Session>();
  private routes: { heading: string; replies: FakeReply[] }[] = [];

  route(heading: string, ...replies: FakeReply[]): this {
    const r = this.routes.find((x) => x.heading === heading);
    if (r) r.replies.push(...replies);
    else this.routes.push({ heading, replies: [...replies] });
    return this;
  }

  remaining(heading: string): number {
    return this.routes.find((r) => r.heading === heading)?.replies.length ?? 0;
  }

  /** Pass to setClaudeCodeQuery. */
  readonly query: ClaudeCodeQuery = (params) => {
    const self = this;
    const gen = (async function* () {
      yield* self.run(params.prompt, params.options);
    })();
    return Object.assign(gen, {
      close: () => {},
      accountInfo: async () => ({
        email: "owner@example.com",
        subscriptionType: "Claude Pro",
        apiProvider: "firstParty" as const,
      }),
    });
  };

  private next(system: string): FakeReply {
    const r = this.routes.find((x) => system.includes(x.heading));
    if (!r) throw new Error(`FakeClaudeCode: no route for system prompt starting "${system.slice(0, 80)}"`);
    const reply = r.replies.shift();
    if (!reply) throw new Error(`FakeClaudeCode: route "${r.heading}" has no replies left`);
    return reply;
  }

  private async *run(prompt: AsyncIterable<SDKUserMessage>, options: Options): AsyncGenerator<SDKMessage> {
    const call = { options, prompts: [] as string[] };
    this.calls.push(call);
    const system = typeof options.systemPrompt === "string" ? options.systemPrompt : "";
    const model = options.model ?? "claude-opus-5-5";
    const sessionId = options.resume ?? options.sessionId ?? randomUUID();
    let session = options.resume ? this.sessions.get(options.resume) : undefined;
    if (options.resume && !session) throw new Error(`FakeClaudeCode: no session ${options.resume}`);
    if (!session) {
      session = { pendingDeferred: null };
      if (options.persistSession !== false) this.sessions.set(sessionId, session);
    }

    // MCP: connect a real client to our in-process server.
    let client: Client | null = null;
    const hh = options.mcpServers?.hh as { type?: string; instance?: { connect: (t: unknown) => Promise<void> } };
    if (hh?.type === "sdk" && hh.instance) {
      const [clientT, serverT] = InMemoryTransport.createLinkedPair();
      await hh.instance.connect(serverT);
      client = new Client({ name: "fake-claude-code", version: "1.0.0" });
      await client.connect(clientT);
    }
    const mcpTools = client ? (await client.listTools()).tools.map((t) => `mcp__hh__${t.name}`) : [];
    const base = { session_id: sessionId, uuid: randomUUID() } as const;
    yield {
      type: "system",
      subtype: "init",
      ...base,
      model,
      tools: [
        ...((options.tools as string[] | undefined) ?? []),
        ...mcpTools,
        ...(options.outputFormat ? ["StructuredOutput"] : []),
      ],
      permissionMode: options.permissionMode,
    } as unknown as SDKMessage;

    const result = (extra: Record<string, unknown>) =>
      ({
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 1,
        duration_ms: 10,
        duration_api_ms: 10,
        result: "",
        stop_reason: "end_turn",
        total_cost_usd: 0.0012,
        usage: USAGE,
        modelUsage: {
          [model]: {
            inputTokens: 120,
            outputTokens: 40,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
            costUSD: 0.0012,
          },
        },
        permission_denials: [],
        ...base,
        uuid: randomUUID(),
        ...extra,
      }) as unknown as SDKMessage;
    const assistant = (content: unknown[], error?: string) =>
      ({
        type: "assistant",
        message: { id: id("msg"), role: "assistant", model, content, stop_reason: null, usage: USAGE },
        parent_tool_use_id: null,
        ...(error ? { error } : {}),
        ...base,
        uuid: randomUUID(),
      }) as unknown as SDKMessage;

    const env = options.env ?? {};
    let first = true;
    for await (const msg of prompt) {
      const userText = textOf(msg.message.content);
      call.prompts.push(userText);
      if (first && session.pendingDeferred) {
        first = false;
        yield result({ stop_reason: "tool_deferred_unavailable", result: "" });
        if (env.CLAUDE_CODE_DROP_UNAVAILABLE_DEFERRED_TOOL !== "1")
          throw new Error("Claude Code process exited with code 1");
        session.pendingDeferred = null;
      }
      first = false;
      const toolResults: FakeRequest["toolResults"] = [];
      let turns = 0;
      while (true) {
        if (++turns > (options.maxTurns ?? 50)) {
          yield result({ subtype: "error_max_turns", is_error: true, num_turns: turns - 1 });
          break;
        }
        const reply = this.next(system);
        const action = typeof reply === "function" ? await reply({ options, userText, toolResults }) : reply;
        if ("rateLimited" in action) {
          yield {
            type: "rate_limit_event",
            rate_limit_info: {
              status: "rejected",
              resetsAt: Math.floor(action.rateLimited.resetsAt.getTime() / 1000),
              rateLimitType: action.rateLimited.type ?? "five_hour",
              utilization: 1,
            },
            ...base,
            uuid: randomUUID(),
          } as unknown as SDKMessage;
          yield assistant([{ type: "text", text: "Claude usage limit reached." }], "rate_limit");
          yield result({ subtype: "error_during_execution", is_error: true });
          break;
        }
        if ("error" in action) {
          yield assistant([{ type: "text", text: `API Error: ${action.error}` }], action.error);
          yield result({ subtype: "error_during_execution", is_error: true });
          break;
        }
        if ("refuse" in action) {
          yield {
            type: "system",
            subtype: "model_refusal_no_fallback",
            original_model: model,
            request_id: null,
            api_refusal_category: action.refuse.category ?? null,
            content: "refused",
            ...base,
            uuid: randomUUID(),
          } as unknown as SDKMessage;
          yield result({ stop_reason: "refusal" });
          break;
        }
        if ("structured" in action) {
          if (!options.outputFormat) throw new Error("FakeClaudeCode: structured reply without outputFormat");
          yield assistant([{ type: "tool_use", id: id("toolu"), name: "StructuredOutput", input: action.structured }]);
          yield result({ structured_output: action.structured, stop_reason: "tool_use" });
          break;
        }
        if (!("tools" in action)) {
          yield assistant([{ type: "text", text: action.text }]);
          yield result({ result: action.text });
          break;
        }
        // Tool calls.
        const calls = action.tools.map((t) => {
          const builtin = ["WebSearch", "WebFetch"].includes(t.name);
          const aliased = options.toolAliases?.[t.name];
          const name = builtin ? t.name : (aliased ?? (t.name.startsWith("mcp__") ? t.name : `mcp__hh__${t.name}`));
          return { id: id("toolu"), name, input: t.input as Record<string, unknown> };
        });
        yield assistant([
          ...(action.text ? [{ type: "text", text: action.text }] : []),
          ...calls.map((c) => ({ type: "tool_use", ...c })),
        ]);
        let deferred = false;
        const resultsBlocks: unknown[] = [];
        for (const c of calls) {
          const decision = await this.preToolUse(options, c, calls.length);
          if (decision?.permissionDecision === "defer" && calls.length === 1) {
            session.pendingDeferred = c;
            deferred = true;
            break;
          }
          let isError = false;
          let text: string;
          if (decision?.permissionDecision === "deny") {
            isError = true;
            text = decision.permissionDecisionReason ?? "denied";
          } else if (c.name.startsWith("mcp__hh__") && client) {
            const allowed = (options.allowedTools ?? []).some(
              (p) => p === c.name || (p.endsWith("*") && c.name.startsWith(p.slice(0, -1))),
            );
            if (!allowed) {
              isError = true;
              text = `Permission to use ${c.name} has been denied.`;
            } else {
              const r = (await client.callTool({ name: c.name.replace("mcp__hh__", ""), arguments: c.input })) as {
                content: { type: string; text?: string }[];
                isError?: boolean;
              };
              isError = !!r.isError;
              text = r.content.map((b) => (b.type === "text" ? b.text : `[${b.type}]`)).join("\n");
            }
          } else if (
            ["WebSearch", "WebFetch"].includes(c.name) &&
            (options.tools as string[] | undefined)?.includes(c.name)
          ) {
            text = `${c.name}: no results (fake)`;
          } else {
            isError = true;
            text = `No such tool available: ${c.name}`;
          }
          toolResults.push({ name: c.name, isError, text });
          resultsBlocks.push({
            type: "tool_result",
            tool_use_id: c.id,
            content: text,
            ...(isError ? { is_error: true } : {}),
          });
        }
        if (deferred) {
          yield result({ stop_reason: "tool_deferred", deferred_tool_use: session.pendingDeferred });
          break;
        }
        yield {
          type: "user",
          message: { role: "user", content: resultsBlocks },
          parent_tool_use_id: null,
          ...base,
          uuid: randomUUID(),
        } as unknown as SDKMessage;
      }
    }
    await client?.close();
  }

  private async preToolUse(
    options: Options,
    c: { id: string; name: string; input: Record<string, unknown> },
    _batch: number,
  ): Promise<{ permissionDecision?: string; permissionDecisionReason?: string } | null> {
    const matchers = (options.hooks?.PreToolUse ?? []) as HookCallbackMatcher[];
    for (const m of matchers) {
      if (m.matcher && !new RegExp(`^(${m.matcher})$`).test(c.name)) continue;
      for (const h of m.hooks) {
        const out = (await h({ hook_event_name: "PreToolUse", tool_name: c.name, tool_input: c.input } as never, c.id, {
          signal: new AbortController().signal,
        })) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
        if (out?.hookSpecificOutput?.permissionDecision) return out.hookSpecificOutput;
      }
    }
    return null;
  }
}
