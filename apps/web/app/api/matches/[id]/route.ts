import { enqueue, eq, getDb, matches, publish } from "@hh/db";
import { z } from "zod";

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("verdict"), verdict: z.enum(["approve", "skip"]), reason: z.string().nullish() }),
  z.object({ action: z.literal("score") }),
  z.object({ action: z.literal("package") }),
]);

/** Verdicts (learning + agreement metric) and on-demand scoring. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return new Response(parsed.error.message, { status: 400 });
  const [m] = await getDb().select().from(matches).where(eq(matches.id, id)).limit(1);
  if (!m) return new Response("match not found", { status: 404 });
  if (parsed.data.action === "package") {
    // Tier B (or any eligible match) on request; tier A builds automatically after scoring.
    if (m.eligibility === "ineligible") return new Response("ineligible for the location policy", { status: 409 });
    const jobId = await enqueue("package.build", { matchId: id, force: true }, { singletonKey: `pkg:${m.postingId}` });
    return Response.json({ ok: true, jobId });
  }
  if (parsed.data.action === "score") {
    const jobId = await enqueue("job.score.now", { matchId: id });
    return Response.json({ ok: true, jobId });
  }
  await getDb()
    .update(matches)
    .set({ userVerdict: parsed.data.verdict, verdictReason: parsed.data.reason ?? null, verdictAt: new Date() })
    .where(eq(matches.id, id));
  await publish({ type: "match.verdict", matchId: id, verdict: parsed.data.verdict });
  return Response.json({ ok: true });
}
