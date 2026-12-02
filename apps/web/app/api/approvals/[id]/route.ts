import { ApprovalStateError, decideAndApply } from "@hh/db";
import { z } from "zod";

const Body = z.object({
  status: z.enum(["approved", "rejected", "skipped"]),
  reasonChip: z.string().nullish(),
  reason: z.string().nullish(),
  edits: z.unknown().optional(),
});

/** Approve / edit / reject one approval from the dashboard; the worker applies the effects. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return new Response(parsed.error.message, { status: 400 });
  try {
    const a = await decideAndApply(id, { ...parsed.data, via: "dashboard" });
    return Response.json({ ok: true, status: a.status });
  } catch (e) {
    return new Response((e as Error).message, { status: e instanceof ApprovalStateError ? 409 : 400 });
  }
}
