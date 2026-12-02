import "server-only";
import { env } from "@hh/core";
import { approvals, eq, getDb, getSetting, humanTasks, inArray, settings, sql } from "@hh/db";

export async function shellData() {
  try {
    const db = getDb();
    const [paused, beat, pendingApprovals, openTasks] = await Promise.all([
      getSetting("global_pause"),
      db.select().from(settings).where(eq(settings.key, "worker.heartbeat")).limit(1),
      db.select({ n: sql<number>`count(*)::int` }).from(approvals).where(eq(approvals.status, "pending")),
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(humanTasks)
        .where(inArray(humanTasks.status, ["open", "notified"])),
    ]);
    return {
      ok: true as const,
      paused,
      heartbeatAt: ((beat[0]?.value as { at?: string } | undefined)?.at ?? null) as string | null,
      inboxCount: (pendingApprovals[0]?.n ?? 0) + (openTasks[0]?.n ?? 0),
      dryRunEnv: env().HH_DRY_RUN,
    };
  } catch (e) {
    return {
      ok: false as const,
      error: e instanceof Error ? e.message : String(e),
      paused: false,
      heartbeatAt: null,
      inboxCount: 0,
      dryRunEnv: env().HH_DRY_RUN,
    };
  }
}
