import { type AgentName, startOfDayIST } from "@hh/core";
import { agentRuns, agentSteps, and, eq, getDb, gte, publish, sql } from "@hh/db";
import type { UsageTotals } from "./pricing";

export type RunStatus =
  | "running"
  | "suspended"
  | "succeeded"
  | "failed"
  | "refused"
  | "budget_exceeded"
  | "max_iterations"
  | "no_result"
  | "cancelled"
  /** Claude subscription usage limit (ADR 005): the job is re-scheduled for the reset time. */
  | "rate_limited";

export type StepType = "llm_call" | "tool_call" | "tool_result" | "note";

const MAX_STR = 4000;

/** Truncates long strings and drops base64 payloads so traces stay small. */
export function truncateForTrace(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return value.length > MAX_STR ? `${value.slice(0, MAX_STR)}... [${value.length} chars]` : value;
  }
  if (typeof value !== "object") return value;
  if (depth > 6) return "[...]";
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => truncateForTrace(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === "data" && typeof v === "string" && v.length > 200) out[k] = `[base64 ${v.length} chars]`;
    else if (k === "signature" && typeof v === "string") out[k] = "[sig]";
    else out[k] = truncateForTrace(v, depth + 1);
  }
  return out;
}

export class RunTrace {
  private seq = 0;
  constructor(
    readonly runId: string,
    readonly agent: string,
  ) {}

  static async start(args: {
    agent: AgentName | string;
    model: string;
    effort: string;
    promptVersion: string;
    input: unknown;
    entityRef?: { kind: string; id: string } | null;
    parentRunId?: string | null;
    dryRun: boolean;
  }): Promise<RunTrace> {
    const [row] = await getDb()
      .insert(agentRuns)
      .values({
        agent: args.agent,
        model: args.model,
        effort: args.effort,
        promptVersion: args.promptVersion,
        input: truncateForTrace(args.input) as object,
        entityRef: args.entityRef ?? null,
        parentRunId: args.parentRunId ?? null,
        dryRun: args.dryRun,
        status: "running",
      })
      .returning({ id: agentRuns.id });
    await publish({ type: "run.started", runId: row!.id, agent: args.agent });
    return new RunTrace(row!.id, args.agent);
  }

  static async resume(runId: string): Promise<RunTrace> {
    const [row] = await getDb().select().from(agentRuns).where(eq(agentRuns.id, runId)).limit(1);
    if (!row) throw new Error(`run ${runId} not found`);
    const t = new RunTrace(runId, row.agent);
    const [m] = await getDb()
      .select({ m: sql<number>`coalesce(max(${agentSteps.seq}), 0)::int` })
      .from(agentSteps)
      .where(eq(agentSteps.runId, runId));
    t.seq = m?.m ?? 0;
    return t;
  }

  async step(
    type: StepType,
    name: string | null,
    data: unknown,
    extra: { tokens?: number; costUsd?: number; ms?: number } = {},
  ): Promise<void> {
    this.seq += 1;
    await getDb()
      .insert(agentSteps)
      .values({
        runId: this.runId,
        seq: this.seq,
        type,
        name,
        data: truncateForTrace(data) as object,
        tokens: extra.tokens ?? 0,
        costUsd: extra.costUsd ?? 0,
        ms: Math.round(extra.ms ?? 0),
      });
    await publish({ type: "run.step", runId: this.runId, agent: this.agent, seq: this.seq, stepType: type, name });
  }

  async totals(t: UsageTotals): Promise<void> {
    await getDb()
      .update(agentRuns)
      .set({
        tokensIn: t.tokensIn,
        tokensOut: t.tokensOut,
        cacheRead: t.cacheRead,
        cacheWrite: t.cacheWrite,
        costUsd: t.costUsd,
      })
      .where(eq(agentRuns.id, this.runId));
  }

  async saveState(state: unknown, status: RunStatus = "suspended"): Promise<void> {
    await getDb()
      .update(agentRuns)
      .set({ state: state as object, status })
      .where(eq(agentRuns.id, this.runId));
    if (status === "suspended") await publish({ type: "run.suspended", runId: this.runId, agent: this.agent });
  }

  async finish(
    status: RunStatus,
    args: { output?: unknown; error?: string | null; totals: UsageTotals },
  ): Promise<void> {
    await getDb()
      .update(agentRuns)
      .set({
        status,
        output: (args.output ?? null) as object | null,
        error: args.error ?? null,
        tokensIn: args.totals.tokensIn,
        tokensOut: args.totals.tokensOut,
        cacheRead: args.totals.cacheRead,
        cacheWrite: args.totals.cacheWrite,
        costUsd: args.totals.costUsd,
        endedAt: new Date(),
      })
      .where(eq(agentRuns.id, this.runId));
    await publish({ type: "run.finished", runId: this.runId, agent: this.agent, status });
  }
}

/** Claude spend today (IST), optionally for one agent. */
export async function spentToday(agent?: string): Promise<number> {
  const [r] = await getDb()
    .select({ s: sql<number>`coalesce(sum(${agentRuns.costUsd}), 0)::float` })
    .from(agentRuns)
    .where(and(gte(agentRuns.startedAt, startOfDayIST()), agent ? eq(agentRuns.agent, agent) : undefined));
  return r?.s ?? 0;
}
