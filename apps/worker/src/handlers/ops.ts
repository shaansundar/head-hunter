import { CaffeinateController, rotateLogs } from "@hh/core";
import { getSetting, notify } from "@hh/db";
import { backupDatabase } from "@hh/db/backup";
import { register } from "../registry";

/** 03:15 IST: pg_dump + artifact manifest (keep 14), then rotate logs over 10 MB. */
register("backup.nightly", async (_d, ctx) => {
  try {
    const r = await backupDatabase();
    const rotated = rotateLogs();
    ctx.log.info({ file: r.file, bytes: r.bytes, pruned: r.pruned.length, rotated }, "backup");
    return { file: r.file, bytes: r.bytes, rotated };
  } catch (e) {
    await notify({
      kind: "alert",
      title: "Nightly backup failed",
      body: (e as Error).message.slice(0, 500),
      priority: "high",
    });
    throw e;
  }
});

const caffeinate = new CaffeinateController();
/** Called every minute with the health check: keeps the Mac awake during working hours when enabled. */
export async function powerTick() {
  return caffeinate.tick(await getSetting("power"));
}
export function stopPower() {
  caffeinate.stop();
}
