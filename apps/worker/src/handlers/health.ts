import { getDb, getPool, publish, settings } from "@hh/db";
import { register } from "../registry";
import { powerTick } from "./ops";

export const startedAt = new Date();

register("health.check", async (_data, ctx) => {
  const { rows } = await getPool().query<{ now: Date }>("select now() as now");
  const value = {
    at: new Date().toISOString(),
    pid: process.pid,
    startedAt: startedAt.toISOString(),
    dbNow: rows[0]?.now,
  };
  await getDb()
    .insert(settings)
    .values({ key: "worker.heartbeat", value })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date() } });
  await publish({ type: "worker.heartbeat", at: value.at });
  await powerTick().catch(() => "unchanged");
  ctx.log.info({ queue: "health.check" }, "health.check ok");
  return value;
});
