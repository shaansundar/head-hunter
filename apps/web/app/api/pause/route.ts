import { setPaused } from "@hh/db";
import { z } from "zod";

export async function POST(req: Request) {
  const body = z.object({ paused: z.boolean() }).parse(await req.json());
  await setPaused(body.paused);
  return Response.json({ ok: true, paused: body.paused });
}
