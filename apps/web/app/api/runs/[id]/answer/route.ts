import { agentRuns, enqueue, eq, getDb } from "@hh/db";
import { z } from "zod";

/** Posts answers to a suspended (ask_user) run; the worker resumes it. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = z.object({ answers: z.record(z.string(), z.unknown()) }).parse(await req.json());
  const [run] = await getDb().select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
  if (!run) return new Response("run not found", { status: 404 });
  if (run.status !== "suspended") return new Response(`run is ${run.status}`, { status: 409 });
  const jobId = await enqueue("agent.resume", { agent: run.agent, runId: id, answers: body.answers });
  return Response.json({ ok: true, jobId });
}
