import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";
import { dataDir, ensureDataDirs, env } from "@hh/core";
import { getPool } from "@hh/db";
import { keychain, probeKeychain, SECRET_NAMES } from "@hh/integrations";

const run = promisify(execFile);

export interface CheckResult {
  name: string;
  ok: boolean;
  level: "required" | "optional";
  detail: string;
  hint?: string;
}

async function version(cmd: string, args: string[] = ["--version"]): Promise<string | null> {
  try {
    const { stdout, stderr } = await run(cmd, args, { timeout: 10_000 });
    return (stdout || stderr).trim().split("\n")[0] ?? "";
  } catch {
    return null;
  }
}

export type ExtraCheck = () => Promise<CheckResult | CheckResult[]>;
const extraChecks: ExtraCheck[] = [];
/** Later phases register more checks (Gmail token, Telegram, browser sessions, LaunchAgents...). */
export function registerDoctorCheck(c: ExtraCheck) {
  extraChecks.push(c);
}

export async function runDoctor(): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  const major = Number(process.versions.node.split(".")[0]);
  out.push({
    name: "Node.js",
    ok: major >= 24,
    level: "required",
    detail: process.version,
    hint: "Install Node 24 (see .nvmrc): brew install node@24 or nvm install 24",
  });

  const docker = await version("docker", ["info", "--format", "{{.ServerVersion}}"]);
  out.push({
    name: "Docker daemon",
    ok: !!docker,
    level: "required",
    detail: docker ? `server ${docker}` : "not reachable",
    hint: "Start Docker Desktop, or: brew install colima docker docker-compose && colima start",
  });

  try {
    const { rows } = await getPool().query<{ v: string }>("select current_setting('server_version') as v");
    const mig = await getPool()
      .query<{ n: number }>("select count(*)::int as n from drizzle.__drizzle_migrations")
      .catch(() => ({ rows: [{ n: 0 }] }));
    out.push({
      name: "Postgres",
      ok: true,
      level: "required",
      detail: `${rows[0]?.v} at ${new URL(env().DATABASE_URL).host}, ${mig.rows[0]?.n ?? 0} migrations applied`,
    });
  } catch (e) {
    out.push({
      name: "Postgres",
      ok: false,
      level: "required",
      detail: e instanceof Error ? e.message : String(e),
      hint: "pnpm db:up && pnpm db:migrate",
    });
  }

  const typst = await version("typst");
  out.push({ name: "typst", ok: !!typst, level: "required", detail: typst ?? "not found", hint: "brew install typst" });
  const pdftotext = await version("pdftotext", ["-v"]);
  out.push({
    name: "poppler (pdftotext, pdftoppm)",
    ok: !!pdftotext && !!(await version("pdftoppm", ["-v"])),
    level: "required",
    detail: pdftotext ?? "not found",
    hint: "brew install poppler",
  });

  const chrome = "/Applications/Google Chrome.app";
  out.push({
    name: "Google Chrome",
    ok: fs.existsSync(chrome),
    level: "required",
    detail: fs.existsSync(chrome) ? chrome : "not installed",
    hint: "Install Google Chrome (the browser runtime drives real Chrome)",
  });

  const kc = probeKeychain();
  out.push({
    name: "macOS Keychain",
    ok: kc.ok,
    level: "required",
    detail: kc.ok ? "read/write ok (service: headhunter)" : (kc.error ?? "failed"),
    hint: "Unlock the login keychain; run from a logged-in GUI session",
  });

  try {
    ensureDataDirs();
    fs.accessSync(dataDir(), fs.constants.W_OK);
    out.push({ name: "Data dir", ok: true, level: "required", detail: dataDir() });
  } catch (e) {
    out.push({ name: "Data dir", ok: false, level: "required", detail: String(e), hint: "Check HH_DATA_DIR" });
  }

  out.push({
    name: "Dry-run lock (HH_DRY_RUN)",
    ok: true,
    level: "optional",
    detail: env().HH_DRY_RUN ? "ON: no real side effects" : "OFF: per-channel dry-run settings decide",
  });

  out.push(...(await llmChecks()));

  for (const c of extraChecks) {
    const r = await c().catch(
      (e): CheckResult => ({ name: "extra check", ok: false, level: "optional", detail: String(e) }),
    );
    out.push(...(Array.isArray(r) ? r : [r]));
  }
  return out;
}

export function printDoctor(results: CheckResult[]): boolean {
  let allRequired = true;
  for (const r of results) {
    const mark = r.ok ? "✓" : r.level === "required" ? "✗" : "!";
    if (!r.ok && r.level === "required") allRequired = false;
    console.log(`${mark} ${r.name.padEnd(30)} ${r.detail}`);
    if (!r.ok && r.hint) console.log(`  ${" ".repeat(30)} → ${r.hint}`);
  }
  console.log(allRequired ? "\nAll required checks passed." : "\nSome required checks failed.");
  return allRequired;
}

/**
 * LLM provider checks (ADR 005). Claude Code: the login and plan, read without a model call, plus the usage
 * windows and any active usage-limit pause. API: the key.
 */
async function llmChecks(): Promise<CheckResult[]> {
  const { llmProvider, claudeCodeAccount, activeLlmPause } = await import("@hh/llm");
  const { getSetting } = await import("@hh/db");
  const provider = await llmProvider().catch(() => "claude_code" as const);
  const hasKey = !!keychain.get(SECRET_NAMES.anthropicApiKey);
  const out: CheckResult[] = [];
  if (provider === "claude_code") {
    const acct = await claudeCodeAccount();
    const signedIn = !acct.error && !!(acct.subscriptionType || acct.email || acct.tokenSource);
    out.push({
      name: "LLM provider: Claude Code login",
      ok: signedIn,
      level: "required",
      detail: signedIn
        ? `signed in to claude.ai${acct.subscriptionType ? ` (${acct.subscriptionType})` : ""}`
        : (acct.error ?? "not signed in"),
      hint: "run `claude`, then /login (or `claude setup-token` and pnpm hh secret:set CLAUDE_CODE_OAUTH_TOKEN)",
    });
    const usage = await getSetting("claude_usage").catch(() => null);
    const pause = await activeLlmPause().catch(() => null);
    const pct = (u: { utilization: number | null } | null | undefined) =>
      u?.utilization == null ? "?" : `${Math.round(u.utilization * 100)}%`;
    out.push({
      name: "Claude usage",
      ok: !pause,
      level: "optional",
      detail: pause
        ? `paused until ${pause.until.toISOString()} (${pause.reason ?? "limit"})`
        : usage?.updatedAt
          ? `5-hour ${pct(usage.fiveHour)} · week ${pct(usage.sevenDay)} (as of ${usage.updatedAt.slice(0, 16)})`
          : "no report yet",
      hint: "model jobs resume on their own at the reset; `pnpm hh llm:resume` clears a pause early",
    });
  }
  out.push({
    name: "Anthropic API key",
    ok: provider === "api" ? hasKey : true,
    level: provider === "api" ? "required" : "optional",
    detail: hasKey ? "found (env or Keychain)" : provider === "api" ? "missing" : "not needed (provider: claude_code)",
    hint: "export ANTHROPIC_API_KEY=… or: pnpm hh secret:set ANTHROPIC_API_KEY",
  });
  return out;
}
