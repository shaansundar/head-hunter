import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Command } from "commander";
import { registerDoctorCheck } from "./doctor";

const uid = () => String(process.getuid?.() ?? os.userInfo().uid);

function launchctl(args: string[]): { ok: boolean; out: string } {
  try {
    return {
      ok: true,
      out: execFileSync("/bin/launchctl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
    };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    return { ok: false, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
  }
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * `launchctl bootout` returns before the old process has exited (the worker drains its jobs first), and bootstrapping
 * the label meanwhile fails with "5: Input/output error". Waits until launchd has let go of the label.
 */
async function bootoutAndWait(label: string, timeoutMs = 60_000): Promise<void> {
  launchctl(["bootout", `gui/${uid()}/${label}`]);
  const until = Date.now() + timeoutMs;
  while (Date.now() < until && launchctl(["print", `gui/${uid()}/${label}`]).ok) await pause(500);
}

async function bootstrap(file: string): Promise<{ ok: boolean; out: string }> {
  let r = launchctl(["bootstrap", `gui/${uid()}`, file]);
  for (let i = 0; !r.ok && i < 5; i++) {
    await pause(2000);
    r = launchctl(["bootstrap", `gui/${uid()}`, file]);
  }
  return r;
}

export function registerOps(program: Command) {
  const service = program
    .command("service")
    .description("Run web and worker as user LaunchAgents (start at login, restart on crash)");

  service
    .command("install")
    .description(
      "Write ~/Library/LaunchAgents/local.headhunter.{web,worker}.plist and start them (needs `pnpm build` first)",
    )
    .option("--print", "print the plists instead of installing")
    .action(async (opts: { print?: boolean }) => {
      const { launchAgentPath, launchAgentPlist, repoRoot, SERVICE_LABEL, servicePath } = await import("@hh/core");
      const root = repoRoot();
      const pathEnv = servicePath({ nodeBin: path.dirname(process.execPath), pathEnv: process.env.PATH ?? "" });
      if (!opts.print && !fs.existsSync(path.join(root, "apps/web/.next/BUILD_ID")))
        throw new Error("No production build of the dashboard: run `pnpm build` first");
      for (const s of ["web", "worker"] as const) {
        const plist = launchAgentPlist(s, { repoRoot: root, pathEnv, dataDir: process.env.HH_DATA_DIR });
        if (opts.print) {
          console.log(plist);
          continue;
        }
        const file = launchAgentPath(SERVICE_LABEL[s]);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        await bootoutAndWait(SERVICE_LABEL[s]);
        fs.writeFileSync(file, plist);
        const r = await bootstrap(file);
        console.log(
          r.ok ? `${SERVICE_LABEL[s]}: installed and started (${file})` : `${SERVICE_LABEL[s]}: ${r.out.trim()}`,
        );
      }
      if (!opts.print) console.log("Dashboard: http://127.0.0.1:3737 · logs: pnpm hh service logs");
    });

  service
    .command("uninstall")
    .description("Stop the LaunchAgents and remove their plists")
    .action(async () => {
      const { launchAgentPath, SERVICE_LABEL } = await import("@hh/core");
      for (const s of ["web", "worker"] as const) {
        launchctl(["bootout", `gui/${uid()}/${SERVICE_LABEL[s]}`]);
        const file = launchAgentPath(SERVICE_LABEL[s]);
        if (fs.existsSync(file)) fs.unlinkSync(file);
        console.log(`${SERVICE_LABEL[s]}: removed`);
      }
    });

  service
    .command("status")
    .description("LaunchAgent state, pid, and the worker heartbeat")
    .action(async () => {
      const { SERVICE_LABEL } = await import("@hh/core");
      for (const s of ["web", "worker"] as const) {
        const r = launchctl(["print", `gui/${uid()}/${SERVICE_LABEL[s]}`]);
        const state = r.out.match(/state = (\w+)/)?.[1] ?? (r.ok ? "unknown" : "not installed");
        const pid = r.out.match(/\bpid = (\d+)/)?.[1];
        console.log(`${SERVICE_LABEL[s].padEnd(26)} ${state}${pid ? ` (pid ${pid})` : ""}`);
      }
      const { eq, getDb, settings } = await import("@hh/db");
      const [beat] = await getDb().select().from(settings).where(eq(settings.key, "worker.heartbeat")).limit(1);
      console.log(`worker heartbeat            ${(beat?.value as { at?: string } | undefined)?.at ?? "never"}`);
    });

  service
    .command("logs")
    .description("The last lines of the web and worker logs")
    .option("-n <lines>", "lines per file", "40")
    .action(async (opts: { n: string }) => {
      const { dataPaths } = await import("@hh/core");
      for (const f of ["worker.log", "worker.err.log", "web.out.log", "web.err.log"]) {
        const p = path.join(dataPaths.logs(), f);
        if (!fs.existsSync(p)) continue;
        const lines = fs.readFileSync(p, "utf8").trimEnd().split("\n").slice(-Number(opts.n));
        console.log(`\n== ${p}\n${lines.join("\n")}`);
      }
    });

  program
    .command("db:migrate")
    .description("Apply pending database migrations")
    .action(async () => {
      const { runMigrations } = await import("@hh/db/migrate");
      await runMigrations();
      console.log("migrations applied");
    });

  program
    .command("db:backup")
    .description("pg_dump the database to ~/.headhunter/backups (keeps 14) with an artifact manifest")
    .action(async () => {
      const { backupDatabase } = await import("@hh/db/backup");
      const r = await backupDatabase();
      console.log(
        `${r.file} (${(r.bytes / 1024).toFixed(0)} KB, ${r.artifacts} artifacts in the manifest)${r.pruned.length ? `; pruned ${r.pruned.length}` : ""}`,
      );
    });

  program
    .command("db:restore [file]")
    .description("Restore a backup (default: the latest) into the database. Destructive: stop the services first.")
    .option("--yes", "confirm overwriting the current data")
    .option("--database <name>", "target database", "headhunter")
    .action(async (file: string | undefined, opts: { yes?: boolean; database: string }) => {
      const { listBackups, restoreDatabase } = await import("@hh/db/backup");
      const target = file ?? listBackups().at(-1)?.file;
      if (!target) throw new Error("no backups found");
      if (!opts.yes) {
        console.log(
          `This replaces the contents of "${opts.database}" with ${target}.\nStop the services (pnpm hh service uninstall, or pnpm hh pause) and re-run with --yes.`,
        );
        return;
      }
      const r = await restoreDatabase(target, { database: opts.database });
      console.log(
        `restored ${target} into ${opts.database}${r.warnings ? ` (warnings: ${r.warnings.slice(0, 200)})` : ""}`,
      );
    });

  program
    .command("drill")
    .description("Kill-switch drill: pause, prove every outward action is blocked, then restore the previous state")
    .action(async () => {
      const { killSwitchDrill } = await import("@hh/agents");
      const r = await killSwitchDrill();
      for (const a of r.results) console.log(`${a.type.padEnd(22)} ${a.status}${a.reason ? ` (${a.reason})` : ""}`);
      console.log(
        r.ok
          ? `\nAll ${r.results.length} action types blocked within ${r.ms} ms; pause restored to ${r.restoredTo}.`
          : "\nDRILL FAILED: some action was not blocked.",
      );
      if (!r.ok) process.exitCode = 1;
    });

  registerDoctorCheck(async () => {
    const { launchAgentPath, SERVICE_LABEL } = await import("@hh/core");
    const { eq, getDb, settings } = await import("@hh/db");
    const { listBackups } = await import("@hh/db/backup");
    const installed = (["web", "worker"] as const).filter((s) => fs.existsSync(launchAgentPath(SERVICE_LABEL[s])));
    const last = listBackups().at(-1);
    const ageH = last ? (Date.now() - last.at.getTime()) / 3600_000 : null;
    const [beat] = await getDb().select().from(settings).where(eq(settings.key, "worker.heartbeat")).limit(1);
    const beatAt = (beat?.value as { at?: string } | undefined)?.at;
    const beatAge = beatAt ? (Date.now() - new Date(beatAt).getTime()) / 60_000 : null;
    const free = (() => {
      try {
        const s = fs.statfsSync(os.homedir());
        return (s.bavail * s.bsize) / 1024 ** 3;
      } catch {
        return null;
      }
    })();
    return [
      {
        name: "LaunchAgents",
        ok: installed.length === 2,
        level: "optional" as const,
        detail: installed.length
          ? `installed: ${installed.join(", ")}`
          : "not installed (run in a terminal with pnpm dev)",
        hint: "pnpm build && pnpm hh service install",
      },
      {
        name: "Worker heartbeat",
        ok: beatAge !== null && beatAge < 3,
        level: "optional" as const,
        detail: beatAge === null ? "never" : `${beatAge.toFixed(0)} min ago`,
        hint: "pnpm hh service status",
      },
      {
        name: "Backups",
        ok: ageH !== null && ageH < 36,
        level: "optional" as const,
        detail: last ? `latest ${path.basename(last.file)} (${ageH!.toFixed(0)} h ago)` : "none yet",
        hint: "pnpm hh db:backup (nightly at 03:15 IST in the worker)",
      },
      {
        name: "Disk space",
        ok: free === null || free > 5,
        level: "optional" as const,
        detail: free === null ? "unknown" : `${free.toFixed(1)} GB free`,
        hint: "free up space (artifacts, backups, Docker)",
      },
    ];
  });
}
