import { enqueue, getDb, profileImports } from "@hh/db";
import { z } from "zod";

export async function POST(req: Request) {
  const { username } = z.object({ username: z.string().regex(/^[A-Za-z0-9-]{1,39}$/) }).parse(await req.json());
  const [imp] = await getDb()
    .insert(profileImports)
    .values({ source: "github", filename: username, status: "queued" })
    .returning();
  await enqueue("profile.import", { importId: imp!.id, source: "github", username });
  return Response.json({ ok: true, importId: imp!.id });
}
