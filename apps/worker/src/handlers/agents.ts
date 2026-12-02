import { getAgent, runByName } from "@hh/agents";
import { register } from "../registry";

interface AgentRunJob {
  agent: string;
  input: unknown;
  entityRef?: { kind: string; id: string } | null;
  parentRunId?: string | null;
  dryRun?: boolean;
}

/** Generic agent execution from the dashboard or other stages. Retryable API errors rethrow for pg-boss retry. */
register<AgentRunJob>("agent.run", async (data, ctx) => {
  const res = await runByName(data.agent, data.input, {
    entityRef: data.entityRef,
    parentRunId: data.parentRunId,
    ...(data.dryRun ? { dryRun: true } : {}),
  });
  ctx.log.info({ agent: data.agent, runId: res.runId, status: res.status, cost: res.costUsd }, "agent run finished");
  if (res.status === "failed" && res.retryable) throw new Error(res.error ?? "retryable agent failure");
  return { runId: res.runId, status: res.status };
});

interface AgentResumeJob {
  agent: string;
  runId: string;
  answers: Record<string, unknown>;
}

/** Resumes a suspended (ask_user) run once the answer is posted. */
register<AgentResumeJob>("agent.resume", async (data, ctx) => {
  const a = getAgent(data.agent);
  if (!a.resume) throw new Error(`agent ${data.agent} is not suspendable`);
  const res = await a.resume(data.runId, data.answers);
  ctx.log.info({ agent: data.agent, runId: res.runId, status: res.status }, "agent resumed");
  return { runId: res.runId, status: res.status };
});
