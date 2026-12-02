import { agentRuns, enqueue, eq, getDb } from "@hh/db";

export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const [run] = await getDb().select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
  if (!run) return new Response("run not found", { status: 404 });
  const jobId = await enqueue("agent.run", {
    agent: run.agent,
    input: run.input,
    entityRef: run.entityRef,
    parentRunId: run.id,
    dryRun: true,
  });
  return Response.json({ ok: true, jobId });
}
