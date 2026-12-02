import { upsertAnswer } from "@hh/db";
import { z } from "zod";

export async function POST(req: Request) {
  const parsed = z
    .object({
      question: z.string().min(3),
      answer: z.string(),
      scope: z.enum(["global", "company", "ats"]).default("global"),
      scopeValue: z.string().nullish(),
    })
    .safeParse(await req.json());
  if (!parsed.success) return new Response(parsed.error.message, { status: 400 });
  const row = await upsertAnswer({ ...parsed.data, source: "user" });
  return Response.json({ ok: true, id: row.id });
}
