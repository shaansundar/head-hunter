import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Root of user data outside the repo: ~/.headhunter, overridable with HH_DATA_DIR. */
export function dataDir(): string {
  const fromEnv = process.env.HH_DATA_DIR;
  if (fromEnv?.trim()) return path.resolve(fromEnv.replace(/^~(?=$|\/)/, os.homedir()));
  return path.join(os.homedir(), ".headhunter");
}

export const dataPaths = {
  root: () => dataDir(),
  artifacts: () => path.join(dataDir(), "artifacts"),
  logs: () => path.join(dataDir(), "logs"),
  backups: () => path.join(dataDir(), "backups"),
  chromeProfile: () => path.join(dataDir(), "chrome-profile"),
  tmp: () => path.join(dataDir(), "tmp"),
  uploads: () => path.join(dataDir(), "uploads"),
  /** Working directory of headhunter's Claude Code sessions (empty; keeps them apart from the owner's projects). */
  claudeCode: () => path.join(dataDir(), "claude-code"),
};

export function ensureDataDirs(): void {
  for (const p of Object.values(dataPaths)) fs.mkdirSync(p(), { recursive: true });
}

let cachedRoot: string | undefined;

/** The monorepo root (the directory holding pnpm-workspace.yaml). */
export function repoRoot(): string {
  if (cachedRoot) return cachedRoot;
  let dir = process.cwd();
  for (;;) {
    if (fs.existsSync(path.join(dir, "pnpm-workspace.yaml"))) return (cachedRoot = dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const here = path.dirname(new URL(import.meta.url).pathname);
  return (cachedRoot = path.resolve(here, "../../.."));
}
