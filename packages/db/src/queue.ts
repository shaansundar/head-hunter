import { env, QUEUE_NAMES, QUEUES, type QueueName } from "@hh/core";
import { PgBoss, type SendOptions } from "pg-boss";

/** Process-wide (globalThis) so Next.js route bundles share one pg-boss instance. */
const g = globalThis as unknown as {
  __hhBoss?: { boss?: PgBoss; starting?: Promise<PgBoss>; role: "worker" | "client" };
};
g.__hhBoss ??= { role: "client" };
const S = g.__hhBoss;

/**
 * Selects how this process uses pg-boss. The worker runs maintenance and cron; every other process (web, CLI)
 * only sends jobs. Call before the first getBoss().
 */
export function setQueueRole(r: "worker" | "client"): void {
  S.role = r;
}

/** Shared pg-boss instance (schema `pgboss` in the same database). */
export function getBoss(): Promise<PgBoss> {
  if (S.boss) return Promise.resolve(S.boss);
  if (!S.starting) {
    S.starting = (async () => {
      const b = new PgBoss({
        connectionString: env().DATABASE_URL,
        schema: "pgboss",
        max: S.role === "client" ? 3 : 10,
        ...(S.role === "client" ? { supervise: false, schedule: false } : {}),
      });
      b.on("error", () => {});
      await b.start();
      await ensureQueues(b);
      S.boss = b;
      return b;
    })().catch((e) => {
      S.starting = undefined;
      throw e;
    });
  }
  return S.starting;
}

export async function ensureQueues(b: PgBoss): Promise<void> {
  const existing = new Set((await b.getQueues()).map((q) => q.name));
  for (const name of QUEUE_NAMES) {
    if (!existing.has(name)) await b.createQueue(name, { retryLimit: 2, retryDelay: 30, retryBackoff: true });
  }
}

export async function enqueue(queue: QueueName, data: object = {}, opts: SendOptions = {}): Promise<string | null> {
  const b = await getBoss();
  return b.send(queue, data, opts);
}

export async function stopBoss(): Promise<void> {
  const b = S.boss;
  S.boss = undefined;
  S.starting = undefined;
  await b?.stop({ graceful: true, timeout: 10_000 });
}

export { QUEUES };
