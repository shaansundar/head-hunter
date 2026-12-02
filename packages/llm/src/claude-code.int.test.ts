import { agentRuns, agentSteps, closeDb, eq, getDb, getSetting, notifications } from "@hh/db";
import { resetTestDb } from "@hh/db/testing";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { setClaudeCodeQuery } from "./claude-code";
import { extract } from "./extract";
import { setLlmProviderOverride } from "./provider";
import { defineAgent, runAgent } from "./runtime";
import { resumeSuspendable, startSuspendable } from "./suspendable";
import { FakeClaudeCode } from "./testing/fake-claude-code";
import { tool } from "./tools";
import { activeLlmPause, isUsageLimitError } from "./usage-limit";

const prompt = { text: "# Toy agent\nYou are a test agent.", version: "test1", path: "inline" };

function toyAgent() {
  return defineAgent({
    name: "toy",
    prompt,
    output: z.object({ answer: z.number(), note: z.string() }),
    tools: () => [
      tool({
        name: "add",
        description: "Add two numbers",
        input: z.object({ a: z.number(), b: z.number() }),
        run: async ({ a, b }) => ({ sum: a + b }),
      }),
    ],
    serverTools: ["web_search"],
    limits: { maxIterations: 6, maxCostUsd: 1 },
    context: async () => "Candidate: test person",
    task: async (input: { q: string }) => input.q,
  });
}

const asked: { question: string; toolUseId?: string }[] = [];
function askingAgent() {
  return defineAgent({
    name: "interviewer",
    prompt: { text: "# Asking agent\nAsk the owner, then submit.", version: "t2", path: "inline" },
    output: z.object({ city: z.string() }),
    tools: () => [
      tool({
        name: "ask_user",
        description: "Ask the owner",
        input: z.object({ question: z.string() }),
        suspend: async (input, ctx) => {
          asked.push({ question: input.question, toolUseId: ctx.toolUseId });
          return { humanTaskId: "ht_1" };
        },
      }),
    ],
    limits: { maxIterations: 6, maxCostUsd: 1 },
    task: async () => "Find the owner's city.",
  });
}

describe("Claude Code provider", () => {
  let fake: FakeClaudeCode;
  beforeEach(async () => {
    await resetTestDb();
    fake = new FakeClaudeCode();
    setClaudeCodeQuery(fake.query);
    setLlmProviderOverride("claude_code");
    asked.length = 0;
  });
  afterEach(() => {
    setClaudeCodeQuery(undefined);
    setLlmProviderOverride(undefined);
  });
  afterAll(closeDb);

  it("runs an agent in an isolated session: MCP tools traced, submit_result, $0 cost", async () => {
    fake.route(
      "# Toy agent",
      { tools: [{ name: "add", input: { a: 2, b: 3 } }] },
      (req) => {
        expect(req.toolResults[0]).toMatchObject({ name: "mcp__hh__add", isError: false });
        expect(req.toolResults[0]!.text).toContain('"sum":5');
        return { tools: [{ name: "submit_result", input: { answer: 5, note: "done" } }] };
      },
      { text: "Done." },
    );
    const res = await runAgent(toyAgent(), { q: "what is 2+3?" });
    expect(res).toMatchObject({ status: "succeeded", output: { answer: 5, note: "done" }, costUsd: 0 });

    // Isolation from the owner's own Claude Code setup, and the login rather than an API key.
    const o = fake.calls[0]!.options;
    expect(o).toMatchObject({
      settingSources: [],
      strictMcpConfig: true,
      tools: ["WebSearch"],
      permissionMode: "dontAsk",
      persistSession: false,
      model: "claude-opus-5-5",
      effort: "low",
    });
    expect(o.allowedTools).toEqual(["mcp__hh__*", "WebSearch"]);
    expect(o.env?.ANTHROPIC_API_KEY).toBeUndefined();
    expect(o.env?.DATABASE_URL).toBeUndefined(); // only an allowlist of the worker's environment is passed
    expect(o.env?.HOME).toBeTruthy();
    expect(o.cwd).toContain("claude-code");
    expect(o.toolAliases).toMatchObject({ add: "mcp__hh__add", web_search: "WebSearch" });
    expect(String(o.systemPrompt)).toContain("submit_result");
    // The candidate context and task arrive as the first message.
    expect(fake.calls[0]!.prompts[0]).toContain("<candidate_context>");

    const [run] = await getDb().select().from(agentRuns).where(eq(agentRuns.id, res.runId));
    expect(run).toMatchObject({ status: "succeeded", tokensIn: 120, tokensOut: 40, costUsd: 0 });
    const steps = await getDb().select().from(agentSteps).where(eq(agentSteps.runId, res.runId));
    const names = steps.sort((a, b) => a.seq - b.seq).map((s) => `${s.type}:${s.name}`);
    expect(names).toContain("tool_call:add");
    expect(names).toContain("tool_result:add");
    expect(names).toContain("note:submit_result");
    const final = steps.find((s) => s.name === "claude_code_result")!;
    expect((final.data as { notionalUsd: number }).notionalUsd).toBeCloseTo(0.0012);
  });

  it("rejects invalid tool input and results, then nudges an agent that ends without submitting", async () => {
    fake.route(
      "# Toy agent",
      { tools: [{ name: "submit_result", input: { answer: "five", note: 1 } }] },
      (req) => {
        expect(req.toolResults[0]!.isError).toBe(true);
        return { text: "I think it is five." };
      },
      (req) => {
        expect(req.userText).toContain("submit_result");
        return { tools: [{ name: "submit_result", input: { answer: 5, note: "ok" } }] };
      },
      { text: "Done." },
    );
    const res = await runAgent(toyAgent(), { q: "2+3" });
    expect(res.status).toBe("succeeded");
    expect(fake.calls[0]!.prompts).toHaveLength(2);
  });

  it("extracts structured output through Claude Code", async () => {
    fake.route("# Extractor", { structured: { label: "positive" } });
    const res = await extract({
      agent: "inbox_triage",
      prompt: { text: "# Extractor\nClassify.", version: "x", path: "inline" },
      schema: z.object({ label: z.enum(["positive", "negative"]) }),
      content: "I love it",
    });
    expect(res).toMatchObject({ status: "succeeded", output: { label: "positive" } });
    const o = fake.calls[0]!.options;
    expect(o.outputFormat).toMatchObject({ type: "json_schema" });
    expect(o.model).toBe("claude-haiku-5-5"); // bulk triage runs on Haiku by default
    expect(o.tools).toEqual([]);
    expect(o.mcpServers).toBeUndefined();
  });

  it("suspends on ask_user through defer and resumes the same session with the answer", async () => {
    fake.route(
      "# Asking agent",
      { tools: [{ name: "ask_user", input: { question: "Which city?" } }] },
      (req) => {
        expect(req.userText).toContain("<answer>Bengaluru</answer>");
        return { tools: [{ name: "submit_result", input: { city: "Bengaluru" } }] };
      },
      { text: "Done." },
    );
    const r1 = await startSuspendable(askingAgent(), {});
    expect(r1.status).toBe("suspended");
    expect(asked).toHaveLength(1);
    expect(r1.pending![0]).toMatchObject({ toolName: "ask_user", humanTaskId: "ht_1" });
    const toolUseId = r1.pending![0]!.toolUseId;
    expect(asked[0]!.toolUseId).toBe(toolUseId);
    const start = fake.calls[0]!.options;
    expect(start.persistSession).toBe(true);
    expect(start.sessionId).toBeTruthy();

    const r2 = await resumeSuspendable(askingAgent(), r1.runId, { [toolUseId]: "Bengaluru" });
    expect(r2).toMatchObject({ status: "succeeded", output: { city: "Bengaluru" } });
    const resumed = fake.calls[1]!.options;
    expect(resumed.resume).toBe(start.sessionId);
    expect(resumed.env?.CLAUDE_CODE_DROP_UNAVAILABLE_DEFERRED_TOOL).toBe("1");
  });

  it("a suspending tool called alongside another tool is refused, not suspended", async () => {
    fake.route(
      "# Asking agent",
      {
        tools: [
          { name: "ask_user", input: { question: "Which city?" } },
          { name: "submit_result", input: { city: "guess" } },
        ],
      },
      { text: "ok" },
    );
    const r = await startSuspendable(askingAgent(), {});
    // The submit in the same batch still counts; ask_user itself returned an error and opened no task.
    expect(asked).toHaveLength(0);
    expect(r.status).toBe("succeeded");
  });

  it("a usage-limit rejection pauses model work until the reset and blocks new runs without a process", async () => {
    const resetsAt = new Date(Date.now() + 2 * 3600_000);
    fake.route("# Toy agent", { rateLimited: { resetsAt, type: "five_hour" } });
    const err = await runAgent(toyAgent(), { q: "x" }).catch((e) => e);
    expect(isUsageLimitError(err)).toBe(true);
    expect(Math.abs(err.retryAt.getTime() - resetsAt.getTime())).toBeLessThan(1500);

    const pause = await activeLlmPause();
    expect(pause?.reason).toBe("five_hour");
    const [run] = await getDb().select().from(agentRuns);
    expect(run!.status).toBe("rate_limited");
    const notes = await getDb().select().from(notifications);
    expect(notes.map((n) => n.title)).toContain("Claude usage limit reached");

    // While paused, no Claude Code process is started at all.
    const again = await extract({
      agent: "scorer",
      prompt: { text: "# X", version: "x", path: "inline" },
      schema: z.object({ a: z.number() }),
      content: "x",
    }).catch((e) => e);
    expect(isUsageLimitError(again)).toBe(true);
    expect(fake.calls).toHaveLength(1);
    const usage = await getSetting("claude_usage");
    expect(usage.fiveHour?.utilization).toBe(1);
  });

  it("never starts the real Claude Code against a test database", async () => {
    setClaudeCodeQuery(undefined);
    const r = await runAgent(toyAgent(), { q: "x" });
    expect(r.status).toBe("failed");
    expect(r.error).toContain("Refusing a real model call against a test database");
    const e = await extract({
      agent: "scorer",
      prompt: { text: "# X", version: "x", path: "inline" },
      schema: z.object({ a: z.number() }),
      content: "x",
    });
    expect(e.status).toBe("failed");
    const runs = await getDb().select().from(agentRuns);
    expect(runs.every((x) => x.status === "failed")).toBe(true);
  });

  it("maps refusals, turn limits and login failures to run statuses", async () => {
    fake.route("# Toy agent", { refuse: { category: "cyber" } });
    expect((await runAgent(toyAgent(), { q: "x" })).status).toBe("refused");

    fake.route(
      "# Toy agent",
      ...Array.from({ length: 7 }, () => ({ tools: [{ name: "add", input: { a: 1, b: 1 } }] })),
    );
    expect((await runAgent(toyAgent(), { q: "x" })).status).toBe("max_iterations");

    fake.route("# Toy agent", { error: "authentication_failed" as const });
    const r = await runAgent(toyAgent(), { q: "x" });
    expect(r).toMatchObject({ status: "failed", retryable: false });
    expect(r.error).toContain("authentication_failed");
    const notes = await getDb().select().from(notifications);
    expect(notes.map((n) => n.title)).toContain("Claude Code needs you to sign in");

    fake.route("# Toy agent", { error: "overloaded" as const });
    expect(await runAgent(toyAgent(), { q: "x" })).toMatchObject({ status: "failed", retryable: true });
  });
});
