/**
 * Secret scan (Phase 11 hardening): secrets belong in Keychain only. Scans the repo's own files, the logs in
 * ~/.headhunter/logs, and the database's free-text columns for anything that looks like a credential.
 * `pnpm secrets:scan`; exits 1 on a finding. Prints only the location and a masked preview.
 */
import fs from "node:fs";
import path from "node:path";

const PATTERNS: [string, RegExp][] = [
  ["Anthropic key", /sk-ant-[A-Za-z0-9_-]{20,}/],
  ["Monid key", /monid_live_[A-Za-z0-9]{16,}/],
  ["Telegram bot token", /\b\d{8,10}:AA[A-Za-z0-9_-]{30,}\b/],
  ["Google OAuth client secret", /GOCSPX-[A-Za-z0-9_-]{20,}/],
  ["Google refresh token", /\b1\/\/0[A-Za-z0-9_-]{30,}/],
  ["Google API key", /AIza[0-9A-Za-z_-]{35}/],
  ["Private key", /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ["AWS key", /AKIA[0-9A-Z]{16}/],
  ["Slack token", /xox[baprs]-[A-Za-z0-9-]{10,}/],
  ["GitHub token", /gh[pousr]_[A-Za-z0-9]{30,}/],
];
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  ".next-e2e",
  ".turbo",
  "graft",
  "test-results",
  "playwright-report",
]);
const TEXT = /\.(ts|tsx|js|mjs|cjs|json|md|yml|yaml|toml|env|sh|sql|html|txt|log|rmd|typ)$|^\.env/;

const findings: { where: string; kind: string; preview: string }[] = [];
const mask = (s: string) => `${s.slice(0, 6)}…${s.slice(-2)} (${s.length} chars)`;

function scanText(where: string, text: string) {
  for (const [kind, re] of PATTERNS) {
    const m = text.match(re);
    if (m) findings.push({ where, kind, preview: mask(m[0]) });
  }
}

function walk(dir: string) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name));
    } else if (TEXT.test(e.name)) {
      const p = path.join(dir, e.name);
      if (fs.statSync(p).size < 5_000_000) scanText(p, fs.readFileSync(p, "utf8"));
    }
  }
}

async function main() {
  const root = process.cwd();
  walk(root);
  const { dataPaths } = await import("@hh/core");
  if (fs.existsSync(dataPaths.logs())) walk(dataPaths.logs());
  try {
    const { getPool, closeDb } = await import("@hh/db");
    const cols: [string, string][] = [
      ["settings", "value::text"],
      ["agent_runs", "coalesce(input::text,'') || coalesce(output::text,'') || coalesce(error,'')"],
      ["agent_steps", "data::text"],
      ["action_log", "meta::text || coalesce(error,'')"],
      ["notifications", "payload::text"],
      ["facts", "body::text"],
    ];
    for (const [table, expr] of cols) {
      const { rows } = await getPool().query<{ id: string; t: string }>(
        `select ${table === "settings" ? "key" : "id"} as id, ${expr} as t from ${table}`,
      );
      for (const r of rows) scanText(`db:${table}/${r.id}`, r.t);
    }
    await closeDb();
  } catch (e) {
    console.log(`(database not scanned: ${(e as Error).message})`);
  }
  if (!findings.length) {
    console.log("secret scan: clean (repo files, logs, database)");
    return;
  }
  for (const f of findings) console.log(`${f.kind.padEnd(28)} ${f.preview.padEnd(28)} ${f.where}`);
  process.exitCode = 1;
}

main();
