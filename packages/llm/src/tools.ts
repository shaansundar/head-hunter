import type Anthropic from "@anthropic-ai/sdk";
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { BetaRunnableTool } from "@anthropic-ai/sdk/lib/tools/BetaRunnableTool";
import { transformJSONSchema } from "@anthropic-ai/sdk/lib/transform-json-schema";
import { z } from "zod";
import type { RunTrace } from "./tracing";

type BetaToolResultContent = Anthropic.Beta.Messages.BetaToolResultBlockParam["content"];

export interface ToolContext {
  runId: string;
  agent: string;
  dryRun: boolean;
  trace: RunTrace;
  entityRef?: { kind: string; id: string } | null;
  signal?: AbortSignal;
  /** Set for suspending tools: the tool_use id the eventual answer must reference. */
  toolUseId?: string;
}

export interface AgentToolSpec<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  input: S;
  /** Returns a string, JSON-serializable value, or tool-result content blocks (e.g. an image). */
  run?: (input: z.infer<S>, ctx: ToolContext) => Promise<unknown>;
  /**
   * Suspending tool (ask_user): the manual loop persists the conversation and returns `suspended`.
   * `onSuspend` opens the human task or question; the answer arrives on resume.
   */
  suspend?: (input: z.infer<S>, ctx: ToolContext) => Promise<{ humanTaskId?: string; note?: string }>;
}

export function tool<S extends z.ZodType>(spec: AgentToolSpec<S>): AgentToolSpec<S> {
  return spec;
}

export function serializeToolOutput(out: unknown): string | Exclude<BetaToolResultContent, string | undefined> {
  if (typeof out === "string") return out;
  if (Array.isArray(out) && out.every((b) => b && typeof b === "object" && "type" in b)) {
    return out as Exclude<BetaToolResultContent, string | undefined>;
  }
  return JSON.stringify(out ?? null);
}

/** Runs one tool with tracing. Errors propagate (the runner turns them into is_error results). */
export async function runTraced<S extends z.ZodType>(spec: AgentToolSpec<S>, input: z.infer<S>, ctx: ToolContext) {
  if (!spec.run) throw new Error(`tool ${spec.name} cannot run directly`);
  const t0 = Date.now();
  await ctx.trace.step("tool_call", spec.name, { input });
  try {
    const out = await spec.run(input, ctx);
    await ctx.trace.step("tool_result", spec.name, { output: out }, { ms: Date.now() - t0 });
    return serializeToolOutput(out);
  } catch (err) {
    await ctx.trace.step(
      "tool_result",
      spec.name,
      { error: err instanceof Error ? err.message : String(err) },
      { ms: Date.now() - t0 },
    );
    throw err;
  }
}

/** A traced runnable tool for client.beta.messages.toolRunner. */
export function toRunnable<S extends z.ZodType>(
  spec: AgentToolSpec<S>,
  ctx: ToolContext,
): BetaRunnableTool<z.infer<S>> {
  return betaZodTool({
    name: spec.name,
    description: spec.description,
    inputSchema: spec.input,
    run: (args) => runTraced(spec, args, ctx),
  }) as BetaRunnableTool<z.infer<S>>;
}

/** Plain tool definition (manual loop). Input is validated with zod before running. */
export function toToolParam(spec: AgentToolSpec): Anthropic.Beta.Messages.BetaTool {
  const schema = z.toJSONSchema(spec.input, { reused: "ref" }) as Record<string, unknown>;
  delete schema.$schema;
  return {
    type: "custom",
    name: spec.name,
    description: spec.description,
    input_schema: schema as Anthropic.Beta.Messages.BetaTool["input_schema"],
  };
}

export const SUBMIT_RESULT = "submit_result";

export const SUBMIT_INSTRUCTIONS = `

## Finishing
When your work is complete, call the \`${SUBMIT_RESULT}\` tool exactly once with the final result. Do not put the final result in plain text, and do not call other tools in the same turn as \`${SUBMIT_RESULT}\`.`;

/** JSON schema for the strict submit_result tool. */
export function strictSchema(schema: z.ZodType): Anthropic.Beta.Messages.BetaTool["input_schema"] {
  return transformJSONSchema(
    z.toJSONSchema(schema, { reused: "ref" }) as Parameters<typeof transformJSONSchema>[0],
  ) as Anthropic.Beta.Messages.BetaTool["input_schema"];
}

/**
 * The strict `submit_result` tool. Claude Opus 5.5 rejects forced tool_choice, so agents finish by calling this
 * tool (the prompt says so) and the schema guarantee comes from `strict: true`.
 */
export function submitResultTool<O>(schema: z.ZodType<O>): BetaRunnableTool<O> {
  return {
    type: "custom",
    name: SUBMIT_RESULT,
    description: "Submit the final result of this task. Call exactly once, at the end.",
    input_schema: strictSchema(schema),
    strict: true,
    run: async (args: O) => {
      schema.parse(args);
      return "Result recorded.";
    },
    parse: (content: unknown) => schema.parse(content),
  } as BetaRunnableTool<O>;
}

export function submitResultParam(schema: z.ZodType): Anthropic.Beta.Messages.BetaTool {
  return {
    type: "custom",
    name: SUBMIT_RESULT,
    description: "Submit the final result of this task. Call exactly once, at the end.",
    input_schema: strictSchema(schema),
    strict: true,
  };
}

export type ServerToolName = "web_search" | "web_fetch";

export function serverTool(name: ServerToolName, maxUses = 8): Anthropic.Beta.Messages.BetaToolUnion {
  return name === "web_search"
    ? ({ type: "web_search_20260209", name: "web_search", max_uses: maxUses } as Anthropic.Beta.Messages.BetaToolUnion)
    : ({ type: "web_fetch_20260209", name: "web_fetch", max_uses: maxUses } as Anthropic.Beta.Messages.BetaToolUnion);
}
