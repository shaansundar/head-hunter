import fs from "node:fs";
import type { Command } from "commander";

export function registerRun(program: Command) {
  program
    .command("run <agent>")
    .description("Run an agent ad hoc and print its result (traced in Runs)")
    .option("-i, --input <file>", "JSON input file (or - for stdin)")
    .option("-j, --json <json>", "inline JSON input")
    .option("--dry-run", "force dry-run: no gateway action performs its irreversible step")
    .action(async (agent: string, opts: { input?: string; json?: string; dryRun?: boolean }) => {
      if (opts.dryRun) process.env.HH_DRY_RUN = "true";
      const { resetEnvCache } = await import("@hh/core");
      resetEnvCache();
      const { runByName } = await import("@hh/agents");
      const raw = opts.json ?? (opts.input ? fs.readFileSync(opts.input === "-" ? 0 : opts.input, "utf8") : "{}");
      const res = await runByName(agent, JSON.parse(raw), { dryRun: opts.dryRun });
      console.log(
        JSON.stringify({ runId: res.runId, status: res.status, error: res.error, output: res.output }, null, 2),
      );
      console.log(
        `tokens in ${res.usage.tokensIn} · out ${res.usage.tokensOut} · cache read ${res.usage.cacheRead} · cache write ${res.usage.cacheWrite} · $${res.costUsd.toFixed(4)}`,
      );
      if (res.status !== "succeeded") process.exitCode = 1;
    });

  program
    .command("repackage <applicationId>")
    .description("Rebuild a package before it is applied (back to packaging; a new approval follows)")
    .option("-r, --reason <text>", "why it is rebuilt", "rebuilt at the owner's request")
    .action(async (applicationId: string, opts: { reason: string }) => {
      const { repackageApplication } = await import("@hh/agents");
      const r = await repackageApplication(applicationId, opts.reason);
      console.log(`Application ${r.applicationId} is back in packaging; the worker rebuilds it and asks for approval.`);
    });
}
