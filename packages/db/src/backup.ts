import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { dataPaths, istParts } from "@hh/core";
import { getPool } from "./client";

/** Nightly backups (SPEC §19): `pg_dump -Fc` from the Postgres container, an artifact manifest, keep 14. */
export const PG_CONTAINER = "headhunter-postgres-1";

function run(
  cmd: string,
  args: string[],
  io: { stdinFile?: string; stdoutFile?: string } = {},
): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: [io.stdinFile ? "pipe" : "ignore", io.stdoutFile ? "pipe" : "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (d) => {
      stderr += String(d);
    });
    if (io.stdoutFile) child.stdout!.pipe(fs.createWriteStream(io.stdoutFile));
    if (io.stdinFile) fs.createReadStream(io.stdinFile).pipe(child.stdin!);
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stderr }));
  });
}

function dbName(): string {
  return new URL(
    process.env.DATABASE_URL ?? "postgres://headhunter:headhunter@127.0.0.1:5442/headhunter",
  ).pathname.slice(1);
}

export interface BackupResult {
  file: string;
  bytes: number;
  manifest: string;
  artifacts: number;
  pruned: string[];
}

/** Dumps the database (custom format) and writes the artifact manifest next to it; prunes beyond `keep`. */
export async function backupDatabase(
  opts: { dir?: string; keep?: number; container?: string; database?: string; now?: Date } = {},
): Promise<BackupResult> {
  const dir = opts.dir ?? dataPaths.backups();
  fs.mkdirSync(dir, { recursive: true });
  const p = istParts(opts.now ?? new Date());
  const pad = (n: number) => String(n).padStart(2, "0");
  // Seconds in the name, and never reuse an existing name: two backups in the same minute (a manual one beside the
  // nightly) used to overwrite each other. Names still sort by time, older HHMM names included.
  const base = `${p.year}${pad(p.month)}${pad(p.day)}-${pad(p.hour)}${pad(p.minute)}${pad(p.second)}`;
  const db = opts.database ?? dbName();
  let stamp = base;
  for (let n = 2; fs.existsSync(path.join(dir, `${db}-${stamp}.dump`)); n++) stamp = `${base}-${n}`;
  const file = path.join(dir, `${db}-${stamp}.dump`);
  const r = await run("docker", ["exec", opts.container ?? PG_CONTAINER, "pg_dump", "-U", "headhunter", "-Fc", db], {
    stdoutFile: file,
  });
  if (r.code !== 0) {
    fs.rmSync(file, { force: true });
    throw new Error(`pg_dump failed (${r.code}): ${r.stderr.trim()}`);
  }
  // The artifact files live outside Postgres: record what the dump refers to.
  const { rows } = await getPool().query<{ id: string; sha256: string; path: string; bytes: number; kind: string }>(
    "select id, sha256, path, bytes, kind from artifacts order by created_at",
  );
  const manifest = path.join(dir, `${db}-${stamp}.artifacts.json`);
  fs.writeFileSync(
    manifest,
    JSON.stringify(
      {
        createdAt: new Date().toISOString(),
        artifactsDir: dataPaths.artifacts(),
        artifacts: rows.map((a) => ({ ...a, present: fs.existsSync(a.path) })),
      },
      null,
      1,
    ),
  );
  const keep = opts.keep ?? 14;
  const dumps = fs
    .readdirSync(dir)
    .filter((f) => f.startsWith(`${db}-`) && f.endsWith(".dump"))
    .sort();
  const pruned: string[] = [];
  for (const f of dumps.slice(0, Math.max(0, dumps.length - keep))) {
    fs.rmSync(path.join(dir, f), { force: true });
    fs.rmSync(path.join(dir, f.replace(/\.dump$/, ".artifacts.json")), { force: true });
    pruned.push(f);
  }
  return { file, bytes: fs.statSync(file).size, manifest, artifacts: rows.length, pruned };
}

export function listBackups(dir = dataPaths.backups()) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".dump"))
    .sort()
    .map((f) => ({
      file: path.join(dir, f),
      bytes: fs.statSync(path.join(dir, f)).size,
      at: fs.statSync(path.join(dir, f)).mtime,
    }));
}

/** Restores a dump into `database` (which must exist) with `pg_restore --clean --if-exists`. Destructive. */
export async function restoreDatabase(file: string, opts: { database: string; container?: string }) {
  if (!fs.existsSync(file)) throw new Error(`no such backup: ${file}`);
  const r = await run(
    "docker",
    [
      "exec",
      "-i",
      opts.container ?? PG_CONTAINER,
      "pg_restore",
      "--clean",
      "--if-exists",
      "--no-owner",
      "-U",
      "headhunter",
      "-d",
      opts.database,
    ],
    { stdinFile: file },
  );
  // pg_restore exits 1 for warnings (e.g. objects that did not exist); real failures print "error:".
  if (r.code !== 0 && /error:/i.test(r.stderr) && !/errors ignored on restore/i.test(r.stderr))
    throw new Error(`pg_restore failed: ${r.stderr.trim().slice(0, 500)}`);
  return { ok: true, warnings: r.stderr.trim() || null };
}
