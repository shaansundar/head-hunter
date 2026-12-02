import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataPaths } from "./paths";
import { istParts } from "./time";

/** Operating the system on this Mac (SPEC §4, Phase 11): LaunchAgents, log rotation, caffeinate. */

export type ServiceName = "web" | "worker";
export const SERVICE_LABEL: Record<ServiceName, string> = {
  web: "local.headhunter.web",
  worker: "local.headhunter.worker",
};

export function launchAgentPath(label: string, home = os.homedir()): string {
  return path.join(home, "Library", "LaunchAgents", `${label}.plist`);
}

/** Programs the services shell out to (resume compile, PDF text, Docker). A LaunchAgent starts with a bare PATH. */
export const SERVICE_TOOLS = ["typst", "pdftotext", "pdftoppm", "docker", "colima"];
const SYSTEM_PATH = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];

/**
 * PATH for the LaunchAgents: this Node, the directory each service tool resolves to on the installer's PATH (typst
 * may live in ~/.local/bin, say), then Homebrew and the system.
 */
export function servicePath(opts: { nodeBin: string; pathEnv: string; exists?: (p: string) => boolean }): string {
  const exists = opts.exists ?? fs.existsSync;
  const dirs = opts.pathEnv.split(":").filter(Boolean);
  const toolDirs = SERVICE_TOOLS.flatMap((t) => {
    const d = dirs.find((x) => exists(path.join(x, t)));
    return d ? [d] : [];
  });
  return [...new Set([opts.nodeBin, ...toolDirs, ...SYSTEM_PATH])].join(":");
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * A user LaunchAgent (not a daemon: headed Chrome and Keychain need the GUI session). It runs the repo's start script
 * at login, restarts on crash with a 30 s throttle, and logs to ~/.headhunter/logs.
 */
export function launchAgentPlist(
  service: ServiceName,
  opts: { repoRoot: string; pathEnv: string; dataDir?: string; env?: Record<string, string> },
): string {
  const label = SERVICE_LABEL[service];
  const logs = path.join(opts.dataDir ?? dataPaths.root(), "logs");
  const env: Record<string, string> = {
    PATH: opts.pathEnv,
    NODE_ENV: "production",
    ...(opts.dataDir ? { HH_DATA_DIR: opts.dataDir } : {}),
    ...(opts.env ?? {}),
  };
  const envXml = Object.entries(env)
    .map(([k, v]) => `      <key>${esc(k)}</key>\n      <string>${esc(v)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${label}</string>
    <key>ProgramArguments</key>
    <array>
      <string>/bin/bash</string>
      <string>${esc(path.join(opts.repoRoot, "scripts", `start-${service}.sh`))}</string>
    </array>
    <key>WorkingDirectory</key>
    <string>${esc(opts.repoRoot)}</string>
    <key>EnvironmentVariables</key>
    <dict>
${envXml}
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
      <key>SuccessfulExit</key>
      <false/>
    </dict>
    <key>ThrottleInterval</key>
    <integer>30</integer>
    <key>ProcessType</key>
    <string>Interactive</string>
    <key>StandardOutPath</key>
    <string>${esc(path.join(logs, `${service}.out.log`))}</string>
    <key>StandardErrorPath</key>
    <string>${esc(path.join(logs, `${service}.err.log`))}</string>
  </dict>
</plist>
`;
}

/**
 * Copy-and-truncate rotation (the writers keep their file handles): `x.log` → `x.log.1` … `x.log.<keep>`.
 * Returns the files rotated.
 */
export function rotateLogs(dir = dataPaths.logs(), opts: { maxBytes?: number; keep?: number } = {}): string[] {
  const maxBytes = opts.maxBytes ?? 10 * 1024 * 1024;
  const keep = opts.keep ?? 5;
  if (!fs.existsSync(dir)) return [];
  const rotated: string[] = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".log")) continue;
    const p = path.join(dir, f);
    if (fs.statSync(p).size < maxBytes) continue;
    for (let i = keep - 1; i >= 1; i--) if (fs.existsSync(`${p}.${i}`)) fs.renameSync(`${p}.${i}`, `${p}.${i + 1}`);
    fs.copyFileSync(p, `${p}.1`);
    fs.truncateSync(p, 0);
    if (fs.existsSync(`${p}.${keep + 1}`)) fs.rmSync(`${p}.${keep + 1}`);
    rotated.push(f);
  }
  return rotated;
}

export interface PowerSetting {
  caffeinate: boolean;
  startHour: number;
  endHour: number;
}

/**
 * Keeps the Mac awake during working hours (optional, SPEC §19: missed schedules are skipped, not burst). Runs
 * `caffeinate -i -s -w <worker pid>`, so it also ends if the worker dies.
 */
export class CaffeinateController {
  private child: ChildProcess | null = null;
  constructor(
    private readonly spawnImpl: (cmd: string, args: string[]) => ChildProcess = (c, a) =>
      spawn(c, a, { stdio: "ignore" }),
  ) {}

  get running() {
    return !!this.child && this.child.exitCode === null && !this.child.killed;
  }

  tick(setting: PowerSetting, now = new Date()): "started" | "stopped" | "unchanged" {
    const h = istParts(now).hour;
    const want = setting.caffeinate && h >= setting.startHour && h < setting.endHour;
    if (want && !this.running) {
      this.child = this.spawnImpl("/usr/bin/caffeinate", ["-i", "-s", "-w", String(process.pid)]);
      return "started";
    }
    if (!want && this.running) {
      this.stop();
      return "stopped";
    }
    return "unchanged";
  }

  stop() {
    this.child?.kill();
    this.child = null;
  }
}
