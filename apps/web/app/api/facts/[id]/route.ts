import { rejectFact, setFactVerified, updateFact } from "@hh/db";
import { z } from "zod";

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("accept") }),
  z.object({ action: z.literal("reject") }),
  z.object({ action: z.literal("unverify") }),
  z.object({ action: z.literal("edit"), body: z.record(z.string(), z.unknown()) }),
]);

/** Confirm-facts actions: accept, edit (supersedes, keeps history), reject. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return new Response(parsed.error.message, { status: 400 });
  try {
    switch (parsed.data.action) {
      case "accept":
        await setFactVerified(id, true);
        break;
      case "unverify":
        await setFactVerified(id, false);
        break;
      case "reject":
        await rejectFact(id);
        break;
      case "edit": {
        const f = await updateFact(id, { body: parsed.data.body, verified: true }, "user_edit");
        return Response.json({ ok: true, id: f.id, ref: f.ref });
      }
    }
    return Response.json({ ok: true });
  } catch (e) {
    return new Response((e as Error).message, { status: 400 });
  }
}
