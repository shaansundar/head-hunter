import { and, eq, getDb, isNull, markRead, notifications } from "@hh/db";
import { z } from "zod";

export async function POST(req: Request) {
  const body = z.object({ id: z.string().optional(), all: z.boolean().optional() }).parse(await req.json());
  if (body.all) {
    await getDb()
      .update(notifications)
      .set({ readAt: new Date() })
      .where(and(eq(notifications.channel, "dashboard"), isNull(notifications.readAt)));
  } else if (body.id) await markRead(body.id);
  return Response.json({ ok: true });
}
