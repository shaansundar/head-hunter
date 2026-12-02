import { FactKind } from "@hh/core";
import { createFact, setKeyValueFact } from "@hh/db";
import { z } from "zod";

const Body = z.union([
  z.object({ kind: z.enum(["logistics", "preference"]), key: z.string(), value: z.unknown() }),
  z.object({ kind: FactKind, body: z.record(z.string(), z.unknown()) }),
]);

/** Manual fact entry from the dashboard (source=user_edit, verified). */
export async function POST(req: Request) {
  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return new Response(parsed.error.message, { status: 400 });
  try {
    const d = parsed.data;
    const f =
      "key" in d
        ? await setKeyValueFact(d.kind, d.key, d.value, "user_edit")
        : await createFact({ kind: d.kind, body: d.body, source: "user_edit" });
    return Response.json({ ok: true, id: f.id, ref: f.ref });
  } catch (e) {
    return new Response((e as Error).message, { status: 400 });
  }
}
