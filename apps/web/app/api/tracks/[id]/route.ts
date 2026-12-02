import { TrackSearch } from "@hh/core";
import { ApprovalStateError, decideApproval, enqueue, eq, getDb, publish, recordEvent, tracks } from "@hh/db";
import { z } from "zod";

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve"), search: TrackSearch.optional(), title: z.string().optional() }),
  z.object({ action: z.literal("reject"), reason: z.string().optional() }),
  z.object({ action: z.literal("pause") }),
  z.object({ action: z.literal("resume") }),
  z.object({ action: z.literal("retire") }),
  z.object({ action: z.literal("search"), search: TrackSearch }),
]);

/** Track decisions. Approvals are recorded here; their effects (fork the track master) run in the worker. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return new Response(parsed.error.message, { status: 400 });
  const [t] = await getDb().select().from(tracks).where(eq(tracks.id, id)).limit(1);
  if (!t) return new Response("track not found", { status: 404 });
  const a = parsed.data;
  try {
    if (a.action === "approve" || a.action === "reject") {
      if (!t.approvalId) return new Response("track has no pending approval", { status: 409 });
      const edits = a.action === "approve" && (a.search || a.title) ? { search: a.search, title: a.title } : null;
      await decideApproval(t.approvalId, {
        status: a.action === "approve" ? "approved" : "rejected",
        via: "dashboard",
        reason: a.action === "reject" ? (a.reason ?? null) : null,
        edits,
      });
      await enqueue("approval.apply", { approvalId: t.approvalId });
      return Response.json({ ok: true });
    }
    // The owner's direct edits are authoritative (only the Supervisor needs approvals for these).
    const next =
      a.action === "pause"
        ? { status: "paused" }
        : a.action === "resume"
          ? { status: "active" }
          : a.action === "retire"
            ? { status: "retired" }
            : { search: a.search };
    await getDb().update(tracks).set(next).where(eq(tracks.id, id));
    await recordEvent({
      entity: { kind: "track", id },
      type: a.action,
      from: t.status,
      to: (next as { status?: string }).status ?? t.status,
    });
    await publish({ type: "track.changed", id });
    return Response.json({ ok: true });
  } catch (e) {
    return new Response((e as Error).message, { status: e instanceof ApprovalStateError ? 409 : 400 });
  }
}
