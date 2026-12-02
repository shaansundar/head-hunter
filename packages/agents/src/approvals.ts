import { TrackSearch } from "@hh/core";
import { eq, getApproval, getDb, publish, recordEvent, tracks } from "@hh/db";
import { ensureMasterDocument, forkDocument } from "@hh/resume";

export type ApplyHandler = (approval: NonNullable<Awaited<ReturnType<typeof getApproval>>>) => Promise<unknown>;
const handlers = new Map<string, ApplyHandler>();

/** Later phases register effects for their approval kinds (application, outreach, autopilot...). */
export function onApprovalDecided(kind: string, handler: ApplyHandler) {
  handlers.set(kind, handler);
}

/**
 * Carries out a decided approval in the worker (the web and Telegram only record decisions). Idempotent: running it
 * twice for the same approval does nothing new.
 */
export async function applyApproval(approvalId: string) {
  const a = await getApproval(approvalId);
  if (!a) throw new Error(`approval ${approvalId} not found`);
  if (a.status === "pending") return { skipped: "still pending" };
  const h = handlers.get(a.kind);
  if (!h) return { skipped: `no handler for ${a.kind}` };
  return h(a);
}

/**
 * Makes a track active with its own master resume (a fork of the master), keeping any title or search edits. Used by
 * approved Strategist proposals and by verticals the owner asked for (ADR 010). A track that is already active with a
 * resume is left as it is.
 */
export async function activateTrack(
  trackId: string,
  opts: { title?: string; search?: TrackSearch; data?: Record<string, unknown> } = {},
) {
  const [t] = await getDb().select().from(tracks).where(eq(tracks.id, trackId)).limit(1);
  if (!t) throw new Error(`track ${trackId} not found`);
  if (t.status === "active" && t.resumeDocumentId) return { activated: t.id, resumeDocumentId: t.resumeDocumentId };
  const title = opts.title ?? t.title;
  const search = opts.search ?? t.search;
  const master = await ensureMasterDocument();
  const { doc } = await forkDocument(master.id, { kind: "track", title: `${title} (track master)`, trackId: t.id });
  await getDb()
    .update(tracks)
    .set({ status: "active", title, search, resumeDocumentId: doc.id })
    .where(eq(tracks.id, t.id));
  await recordEvent({
    entity: { kind: "track", id: t.id },
    type: "transition",
    from: t.status,
    to: "active",
    data: { resumeDocumentId: doc.id, ...opts.data },
  });
  await publish({ type: "track.changed", id: t.id, status: "active" });
  return { activated: t.id, resumeDocumentId: doc.id };
}

/** Track approvals (SPEC §7.3): create → activate + fork the track master resume; tune → new search; retire. */
onApprovalDecided("track", async (a) => {
  const p = a.payload as { action: "create" | "tune" | "retire"; trackId: string; searchChanges?: unknown };
  const [t] = await getDb().select().from(tracks).where(eq(tracks.id, p.trackId)).limit(1);
  if (!t) throw new Error(`track ${p.trackId} not found`);
  const edits = (a.edits ?? {}) as { search?: unknown; title?: string };
  if (a.status !== "approved") {
    if (p.action === "create" && t.status === "proposed") {
      await getDb()
        .update(tracks)
        .set({ status: "rejected", notes: a.reason ?? null })
        .where(eq(tracks.id, t.id));
      await recordEvent({ entity: { kind: "track", id: t.id }, type: "transition", from: "proposed", to: "rejected" });
    }
    return { status: a.status };
  }
  if (p.action === "create") {
    if (t.status === "active" && t.resumeDocumentId) return { already: true };
    return activateTrack(t.id, {
      search: edits.search ? TrackSearch.parse(edits.search) : undefined,
      title: edits.title,
    });
  }
  if (p.action === "tune") {
    const search = TrackSearch.parse(edits.search ?? p.searchChanges);
    await getDb().update(tracks).set({ search }).where(eq(tracks.id, t.id));
    await recordEvent({ entity: { kind: "track", id: t.id }, type: "search_tuned", data: { search } });
    await publish({ type: "track.changed", id: t.id });
    return { tuned: t.id };
  }
  await getDb().update(tracks).set({ status: "retired" }).where(eq(tracks.id, t.id));
  await recordEvent({ entity: { kind: "track", id: t.id }, type: "transition", from: t.status, to: "retired" });
  await publish({ type: "track.changed", id: t.id, status: "retired" });
  return { retired: t.id };
});
