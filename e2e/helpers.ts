import { execFileSync } from "node:child_process";

export const E2E_DB = "postgres://headhunter:headhunter@127.0.0.1:5442/headhunter_test";
const env = {
  ...process.env,
  DATABASE_URL: E2E_DB,
  HH_DRY_RUN: "true",
  LOG_LEVEL: "silent",
  HH_DATA_DIR: "/tmp/hh-e2e-data",
  // Seeds script the model (MockAnthropic); never the owner's Claude Code.
  HH_LLM_PROVIDER: "api",
};

/** Runs the `hh` CLI against the test database. */
export function hh(...args: string[]): string {
  return execFileSync("pnpm", ["hh", ...args], { env, stdio: "pipe" }).toString();
}

/** Runs an e2e seed scenario (e2e/seed.ts) against the test database and returns its JSON output. */
export function seed<T = Record<string, string>>(scenario: string, ...args: string[]): T {
  const out = execFileSync("pnpm", ["exec", "tsx", "e2e/seed.ts", scenario, ...args], {
    env,
    stdio: "pipe",
  }).toString();
  const line =
    out
      .trim()
      .split("\n")
      .filter((l) => l.startsWith("{"))
      .at(-1) ?? "{}";
  return JSON.parse(line) as T;
}
