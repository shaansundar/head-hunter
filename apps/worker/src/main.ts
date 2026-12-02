import { CRONS, createLogger, ensureDataDirs, env, QUEUES, TZ } from "@hh/core";
import { closeDb, getBoss, publish, setQueueRole, stopBoss } from "@hh/db";
import { workerContext } from "./context";
import "./handlers";
import { registered, runJob } from "./registry";
import { startTelegram, stopTelegram } from "./telegram";

const log = createLogger("worker");

async function main() {
  ensureDataDirs();
  setQueueRole("worker");
  const boss = await getBoss();
  const ctx = workerContext();
  log.info({ dryRun: env().HH_DRY_RUN }, "worker starting");

  for (const [queue, handler] of registered()) {
    const concurrency = QUEUES[queue].concurrency;
    await boss.work(queue, { batchSize: 1, localConcurrency: concurrency, pollingIntervalSeconds: 2 }, async (jobs) => {
      for (const job of jobs) {
        const t0 = Date.now();
        try {
          const out = await runJob(queue, handler, job, ctx);
          log.debug({ queue, jobId: job.id, ms: Date.now() - t0 }, "job done");
          return out;
        } catch (err) {
          log.error({ queue, jobId: job.id, err }, "job failed");
          throw err;
        }
      }
    });
  }

  for (const c of CRONS) {
    if (!registered().has(c.queue)) continue;
    await boss.schedule(c.queue, c.cron, c.data ?? {}, { tz: TZ, missed: "skip" });
  }
  await startTelegram(log);
  // Run the health check once at startup so the dashboard shows the worker immediately.
  await boss.send("health.check", {});
  await publish({ type: "worker.started", pid: process.pid });
  log.info({ queues: [...registered().keys()] }, "worker ready");
}

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, "worker draining");
  try {
    await publish({ type: "worker.stopped", pid: process.pid }).catch(() => {});
    await stopTelegram();
    (await import("./handlers/ops")).stopPower();
    await (await import("@hh/browser"))
      .browser()
      .close()
      .catch(() => {});
    await stopBoss();
  } finally {
    await closeDb().catch(() => {});
    process.exit(0);
  }
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

main().catch((err) => {
  log.fatal({ err }, "worker failed to start");
  process.exit(1);
});
