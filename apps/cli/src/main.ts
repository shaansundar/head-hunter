import { env } from "@hh/core";
import { closeDb, setPaused, stopBoss } from "@hh/db";
import { keychain } from "@hh/integrations";
import { Command } from "commander";
import { registerCommands } from "./commands";
import { printDoctor, runDoctor } from "./commands/doctor";

const program = new Command();
program.name("hh").description("Headhunter operator CLI").version("0.1.0");

program
  .command("doctor")
  .description("Check every dependency and integration")
  .action(async () => {
    const ok = printDoctor(await runDoctor());
    process.exitCode = ok ? 0 : 1;
  });

program
  .command("pause")
  .description("Kill switch: block every outward action and drain the worker")
  .action(async () => {
    await setPaused(true);
    console.log("Paused. The gateway now blocks every action.");
  });

program
  .command("resume")
  .description("Lift the kill switch")
  .action(async () => {
    await setPaused(false);
    console.log("Resumed.");
  });

program
  .command("secret:set <name>")
  .description("Store a secret in the macOS Keychain (service: headhunter). Reads the value from stdin.")
  .action(async (name: string) => {
    const value = await readStdin();
    if (!value) throw new Error("no value on stdin");
    keychain.set(name, value);
    console.log(`Stored ${name} in Keychain.`);
  });

registerCommands(program);

/** A refused connection to the database's port means Postgres (or Colima under it) isn't running. */
function dbPort(): number {
  return Number(new URL(env().DATABASE_URL).port || 5432);
}

function isDbDown(e: unknown, port = dbPort()): boolean {
  for (let c: unknown = e; c; c = (c as { cause?: unknown }).cause) {
    const x = c as { code?: string; port?: number; errors?: unknown[] };
    if (x.code === "ECONNREFUSED" && (x.port === undefined || x.port === port)) return true;
    if (Array.isArray(x.errors) && x.errors.some((y) => isDbDown(y, port))) return true;
  }
  return false;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    process.stdout.write("value: ");
  }
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) {
    chunks.push(c as Buffer);
    if (process.stdin.isTTY && String(c).includes("\n")) break;
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

program
  .parseAsync(process.argv)
  .catch((e) => {
    if (isDbDown(e))
      console.error(`Postgres isn't running (port ${dbPort()}). Start it first: colima start && pnpm db:up`);
    else console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await stopBoss().catch(() => {});
    await closeDb().catch(() => {});
  });
