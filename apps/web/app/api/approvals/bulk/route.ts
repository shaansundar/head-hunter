import { and, approvals, decideAndApply, eq, getDb } from "@hh/db";
import { z } from "zod";

/** Bulk-approve every pending application approval in a tier (default: A). */
export async function POST(req: Request) {
  const { tier } = z.object({ tier: z.enum(["A", "B"]).default("A") }).parse(await req.json().catch(() => ({})));
  const rows = await getDb()
    .select({ id: approvals.id })
    .from(approvals)
    .where(and(eq(approvals.status, "pending"), eq(approvals.kind, "application"), eq(approvals.tier, tier)));
  let n = 0;
  for (const r of rows) {
    try {
      await decideAndApply(r.id, { status: "approved", via: "dashboard", reason: `bulk tier ${tier}` });
      n++;
    } catch {}
  }
  return Response.json({ ok: true, approved: n });
}
