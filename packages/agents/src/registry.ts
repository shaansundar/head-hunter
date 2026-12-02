import type { AgentName } from "@hh/core";
import type { RunOptions, RunResult } from "@hh/llm";
import type { z } from "zod";

export interface RegisteredAgent<I = any, O = any> {
  name: AgentName;
  description: string;
  input: z.ZodType<I>;
  run: (input: I, opts?: RunOptions) => Promise<RunResult<O>>;
  /** Present for suspendable agents (ask_user). */
  resume?: (runId: string, answers: Record<string, unknown>, opts?: RunOptions) => Promise<RunResult<O>>;
}

const registry = new Map<string, RegisteredAgent>();

export function registerAgent<I, O>(a: RegisteredAgent<I, O>): RegisteredAgent<I, O> {
  registry.set(a.name, a as RegisteredAgent);
  return a;
}

export function getAgent(name: string): RegisteredAgent {
  const a = registry.get(name);
  if (!a) throw new Error(`unknown agent "${name}". Known: ${[...registry.keys()].join(", ")}`);
  return a;
}

export function listAgents(): RegisteredAgent[] {
  return [...registry.values()];
}

/** Validates input and runs an agent by name (CLI, worker `agent.run` queue, evals). */
export async function runByName(name: string, input: unknown, opts: RunOptions = {}) {
  const a = getAgent(name);
  return a.run(a.input.parse(input), opts);
}
