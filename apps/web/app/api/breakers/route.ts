import { getSetting, publish, setSetting } from "@hh/db";
import { z } from "zod";

/**
 * Acknowledge a tripped breaker from the dashboard (SPEC §11.4). Kept in the web app (no agents import): the same
 * rule as `acknowledgeBreaker`: closed once its pause has elapsed, otherwise marked acknowledged.
 */
export async function POST(req: Request) {
  const { site } = z.object({ site: z.string() }).parse(await req.json());
  const breakers = await getSetting("breakers");
  const b = breakers[site];
  if (!b) return new Response("no such breaker", { status: 404 });
  const expired = b.until ? new Date(b.until).getTime() <= Date.now() : true;
  breakers[site] = expired
    ? { ...b, tripped: false, acknowledged: true, consecutiveFailures: 0, reason: null }
    : { ...b, acknowledged: true };
  await setSetting("breakers", breakers);
  await publish({ type: "breaker", site, tripped: breakers[site]!.tripped });
  return Response.json({ ok: true, breaker: breakers[site] });
}
