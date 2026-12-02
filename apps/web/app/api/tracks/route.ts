import { requestTrackProposals } from "@hh/db";

/**
 * Ask A3 for track proposals (runs in the worker), once at a time (ADR 008). With no tracks yet it proposes an
 * initial set; once tracks exist it reviews them. 409 while the Strategist is already working.
 */
export async function POST() {
  const r = await requestTrackProposals();
  if (!r.queued)
    return Response.json(
      { ok: false, busySince: r.busySince.toISOString(), error: "The Career Strategist is already working on it." },
      { status: 409 },
    );
  return Response.json({ ok: true, mode: r.mode, jobId: r.jobId });
}
