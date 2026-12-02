import { agentRuns, agentSteps, closeDb, eq, getDb, llmBatches, setSetting } from "@hh/db";
import { resetTestDb } from "@hh/db/testing";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { pollBatches, registerBatchHandler, submitBatch } from "./batches";
import { setAnthropicFactory } from "./client";
import { extract } from "./extract";
import { defineAgent, runAgent } from "./runtime";
import { resumeSuspendable, startSuspendable } from "./suspendable";
import { MockAnthropic, refusal, submit, text, toolUse } from "./testing/mock-anthropic";
import { tool } from "./tools";

const prompt = { text: "You are a test agent.", version: "test1", path: "inline" };

function toyAgent(opts: { maxCostUsd?: number; stream?: boolean } = {}) {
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
      tool({
        name: "lookup",
        description: "Look up a word",
        input: z.object({ word: z.string() }),
        run: async ({ word }) => `definition of ${word}`,
      }),
    ],
    limits: { maxIterations: 6, maxCostUsd: opts.maxCostUsd ?? 1 },
    stream: opts.stream,
    context: async () => "Candidate: test person",
    task: async (input: { q: string }) => input.q,
  });
}

describe("agent runtime", () => {
  let mock: MockAnthropic;
  beforeEach(async () => {
    await resetTestDb();
    mock = new MockAnthropic();
    setAnthropicFactory(() => mock.client());
  });
  afterEach(() => setAnthropicFactory(undefined));
  afterAll(closeDb);

  it("runs a two-tool agent, traces every step and totals tokens and cost", async () => {
    mock.push(
      toolUse("add", { a: 2, b: 3 }, { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 2000 }),
      toolUse("lookup", { word: "five" }, { input_tokens: 200, output_tokens: 100, cache_read_input_tokens: 2000 }),
      submit({ answer: 5, note: "done" }, { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 2000 }),
    );
    const res = await runAgent(toyAgent(), { q: "what is 2+3?" });
    expect(res.status).toBe("succeeded");
    expect(res.output).toEqual({ answer: 5, note: "done" });

    const [run] = await getDb().select().from(agentRuns).where(eq(agentRuns.id, res.runId));
    expect(run).toMatchObject({
      status: "succeeded",
      tokensIn: 1300,
      tokensOut: 250,
      cacheRead: 4000,
      cacheWrite: 2000,
    });
    // 1300 in * $4 + 250 out * $20 + 4000 cache reads * $0.20 + 2000 cache writes * $5 (per MTok)
    expect(run!.costUsd).toBeCloseTo((1300 * 4 + 250 * 20 + 4000 * 0.2 + 2000 * 5) / 1e6, 8);

    const steps = await getDb().select().from(agentSteps).where(eq(agentSteps.runId, res.runId));
    const kinds = steps.sort((a, b) => a.seq - b.seq).map((s) => `${s.type}:${s.name}`);
    expect(kinds).toEqual([
      "llm_call:claude-opus-5-5",
      "tool_call:add",
      "tool_result:add",
      "llm_call:claude-opus-5-5",
      "tool_call:lookup",
      "tool_result:lookup",
      "llm_call:claude-opus-5-5",
      "note:submit_result",
    ]);

    // Request shape: caching layout, explicit effort, fallbacks, strict submit_result, tool result fed back.
    const first = mock.messageRequests[0]!.body as any;
    expect(first.output_config).toEqual({ effort: "low" });
    expect(first.fallbacks).toBe("default");
    expect(mock.messageRequests[0]!.headers["anthropic-beta"]).toContain("server-side-fallback-2026-07-01");
    expect(first.system[0].cache_control).toEqual({ type: "ephemeral" });
    expect(first.messages[0].content[0].text).toContain("<candidate_context>");
    expect(first.messages[0].content[0].cache_control).toEqual({ type: "ephemeral" });
    expect(first.messages[0].content[1]).toEqual({ type: "text", text: "what is 2+3?" });
    expect(first.messages[0].content[1].cache_control).toBeUndefined();
    expect(first.tool_choice).toBeUndefined();
    const submitTool = first.tools.find((t: any) => t.name === "submit_result");
    expect(submitTool.strict).toBe(true);
    expect(submitTool.input_schema.additionalProperties).toBe(false);
    expect(first.tools.map((t: any) => t.name)).toEqual(["add", "lookup", "submit_result"]);
    const second = mock.messageRequests[1]!.body as any;
    const toolResult = second.messages.at(-1).content[0];
    expect(toolResult).toMatchObject({ type: "tool_result", content: JSON.stringify({ sum: 5 }) });
    // The system prompt is byte-identical across calls (cache stability).
    expect(JSON.stringify(second.system)).toBe(JSON.stringify(first.system));
  });

  it("uses model and effort from Settings → Models", async () => {
    await setSetting("agents", {
      ...(await import("@hh/core")).DEFAULT_AGENT_CONFIG,
      toy: { model: "claude-sonnet-5-5", effort: "high" },
    });
    mock.push(submit({ answer: 1, note: "x" }));
    const res = await runAgent(toyAgent(), { q: "q" });
    expect(res.status).toBe("succeeded");
    const body = mock.messageRequests[0]!.body as any;
    expect(body.model).toBe("claude-sonnet-5-5");
    expect(body.output_config.effort).toBe("high");
  });

  it("stops cleanly with budget_exceeded when maxCostUsd is exceeded", async () => {
    mock.push(
      toolUse("add", { a: 1, b: 1 }, { input_tokens: 100_000, output_tokens: 10_000 }),
      submit({ answer: 2, note: "" }),
    );
    const res = await runAgent(toyAgent({ maxCostUsd: 0.1 }), { q: "q" });
    expect(res.status).toBe("budget_exceeded");
    expect(mock.messageRequests).toHaveLength(1);
    const [run] = await getDb().select().from(agentRuns).where(eq(agentRuns.id, res.runId));
    expect(run!.status).toBe("budget_exceeded");
    expect(run!.endedAt).not.toBeNull();
  });

  it("refuses to start once the daily Claude cap is spent", async () => {
    const caps = (await import("@hh/core")).DEFAULT_CAPS;
    await setSetting("caps", { ...caps, claude: { dailyUsd: 0.000001, warnRatio: 0.8 } });
    mock.push(submit({ answer: 1, note: "" }, { input_tokens: 1000 }));
    expect((await runAgent(toyAgent(), { q: "q" })).status).toBe("succeeded");
    const blocked = await runAgent(toyAgent(), { q: "q" });
    expect(blocked.status).toBe("budget_exceeded");
    expect(blocked.error).toContain("Daily Claude cap");
  });

  it("ends with status refused on a refusal stop reason", async () => {
    mock.push(refusal());
    const res = await runAgent(toyAgent(), { q: "q" });
    expect(res.status).toBe("refused");
    expect(res.error).toContain("cyber");
  });

  it("nudges an agent that ends its turn without submit_result", async () => {
    mock.push(text("The answer is 4."), submit({ answer: 4, note: "nudged" }));
    const res = await runAgent(toyAgent(), { q: "2+2" });
    expect(res.status).toBe("succeeded");
    const last = (mock.messageRequests[1]!.body as any).messages;
    expect(last.at(-2).role).toBe("assistant");
    expect(last.at(-1).content).toContain("submit_result");
  });

  it("sends an invalid result back as a tool error and accepts the corrected one", async () => {
    mock.push(submit({ answer: "five" }), submit({ answer: 5, note: "fixed" }));
    const res = await runAgent(toyAgent(), { q: "q" });
    expect(res.status).toBe("succeeded");
    const second = (mock.messageRequests[1]!.body as any).messages.at(-1).content[0];
    expect(second.is_error).toBe(true);
  });

  it("sends clear_tool_uses context editing for long-loop agents", async () => {
    mock.push(submit({ answer: 1, note: "" }));
    const def = { ...toyAgent(), contextEditing: true };
    expect((await runAgent(def, { q: "q" })).status).toBe("succeeded");
    const req = mock.messageRequests[0]!;
    expect(req.headers["anthropic-beta"]).toContain("context-management-2025-06-27");
    expect((req.body as any).context_management.edits[0]).toMatchObject({
      type: "clear_tool_uses_20250919",
      exclude_tools: ["submit_result", "ask_user"],
    });
  });

  it("works with streaming", async () => {
    mock.push(toolUse("add", { a: 1, b: 2 }), submit({ answer: 3, note: "streamed" }));
    const res = await runAgent(toyAgent({ stream: true }), { q: "q" });
    expect(res.status).toBe("succeeded");
    expect(res.output?.note).toBe("streamed");
    expect((mock.messageRequests[0]!.body as any).stream).toBe(true);
  });

  it("suspends on ask_user, persists append-only history, and resumes with the answer", async () => {
    const asked: unknown[] = [];
    const interviewer = defineAgent({
      name: "interviewer",
      prompt,
      output: z.object({ summary: z.string() }),
      tools: () => [
        tool({
          name: "ask_user",
          description: "Ask the user",
          input: z.object({ question: z.string() }),
          suspend: async (input) => {
            asked.push(input);
            return { humanTaskId: "task1" };
          },
        }),
        tool({
          name: "save_fact",
          description: "Save",
          input: z.object({ fact: z.string() }),
          run: async () => "saved",
        }),
      ],
      limits: { maxIterations: 10, maxCostUsd: 1 },
      task: async () => "Interview the user.",
    });
    const thinking = { type: "thinking", thinking: "hmm", signature: "sig123" };
    mock.push({
      content: [thinking, { type: "tool_use", id: "tu_ask", name: "ask_user", input: { question: "Team size?" } }],
      stop_reason: "tool_use",
    });
    const started = await startSuspendable(interviewer, {});
    expect(started.status).toBe("suspended");
    expect(started.pending?.[0]?.toolUseId).toBe("tu_ask");
    expect(asked).toEqual([{ question: "Team size?" }]);
    const [suspended] = await getDb().select().from(agentRuns).where(eq(agentRuns.id, started.runId));
    expect(suspended!.status).toBe("suspended");
    const stored = (suspended!.state as any).messages;
    expect(stored[1].content[0]).toEqual(thinking); // assistant turn stored verbatim, signature included

    mock.push(toolUse("save_fact", { fact: "team of 4" }), submit({ summary: "Led a team of 4" }));
    const done = await resumeSuspendable(interviewer, started.runId, { tu_ask: { value: 4 } });
    expect(done.status).toBe("succeeded");
    expect(done.output).toEqual({ summary: "Led a team of 4" });
    const resumedReq = mock.messageRequests[1]!.body as any;
    expect(resumedReq.messages[1].content[0]).toEqual(thinking);
    expect(resumedReq.messages[2].content[0]).toMatchObject({
      type: "tool_result",
      tool_use_id: "tu_ask",
      content: '{"value":4}',
    });
  });

  it("extracts structured output with messages.parse", async () => {
    mock.push(text(JSON.stringify({ name: "Asha", years: 7 })));
    const res = await extract({
      agent: "profile_builder",
      prompt,
      schema: z.object({ name: z.string(), years: z.number() }),
      content: "Asha has 7 years of experience.",
    });
    expect(res.status).toBe("succeeded");
    expect(res.output).toEqual({ name: "Asha", years: 7 });
    const body = mock.messageRequests[0]!.body as any;
    expect(body.output_config.format.type).toBe("json_schema");
    expect(body.output_config.effort).toBe("high");
  });

  it("submits and polls Message Batches keyed by custom_id", async () => {
    const seen: string[] = [];
    registerBatchHandler("test.purpose", {
      agent: "scorer",
      onResult: async (customId, entry) => {
        if (entry.result.type === "succeeded") seen.push(customId);
      },
    });
    mock.batchReply = (id) => text(`scored ${id}`);
    await submitBatch("test.purpose", [
      {
        custom_id: "p1:t1",
        params: { model: "claude-opus-5-5", max_tokens: 100, messages: [{ role: "user", content: "a" }] },
      },
      {
        custom_id: "p2:t1",
        params: { model: "claude-opus-5-5", max_tokens: 100, messages: [{ role: "user", content: "b" }] },
      },
    ]);
    expect((await pollBatches()).ended).toBe(0);
    mock.endAllBatches();
    const r = await pollBatches();
    expect(r).toMatchObject({ ended: 1, results: 2 });
    expect(seen.sort()).toEqual(["p1:t1", "p2:t1"]);
    const [b] = await getDb().select().from(llmBatches);
    expect(b!.status).toBe("ended");
    const runs = await getDb().select().from(agentRuns).where(eq(agentRuns.agent, "scorer"));
    expect(runs).toHaveLength(2);
    expect(runs[0]!.costUsd).toBeCloseTo((100 * 4 + 50 * 20) / 1e6 / 2, 10);
  });
});
