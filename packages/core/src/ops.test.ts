import type { ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CaffeinateController, launchAgentPath, launchAgentPlist, rotateLogs, servicePath } from "./ops";

describe("ops", () => {
  it("writes valid user LaunchAgent plists that run the start scripts and log to the data dir", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-plist-"));
    for (const s of ["web", "worker"] as const) {
      const xml = launchAgentPlist(s, {
        repoRoot: "/Users/me/code/head-hunter",
        pathEnv: "/opt/homebrew/bin:/usr/bin:/bin",
        dataDir: "/Users/me/.headhunter",
        env: { NOTE: "a&b" },
      });
      const f = path.join(dir, `${s}.plist`);
      fs.writeFileSync(f, xml);
      if (process.platform === "darwin")
        expect(execFileSync("/usr/bin/plutil", ["-lint", f], { encoding: "utf8" })).toContain("OK");
      expect(xml).toContain(`<string>local.headhunter.${s}</string>`);
      expect(xml).toContain(`/Users/me/code/head-hunter/scripts/start-${s}.sh`);
      expect(xml).toContain(`/Users/me/.headhunter/logs/${s}.out.log`);
      expect(xml).toContain("<key>RunAtLoad</key>");
      expect(xml).toContain("a&amp;b");
    }
    expect(launchAgentPath("local.headhunter.web", "/Users/me")).toBe(
      "/Users/me/Library/LaunchAgents/local.headhunter.web.plist",
    );
  });

  it("puts the directory of each tool the services run on the LaunchAgent PATH", () => {
    const on = new Set(["/Users/me/.local/bin/typst", "/opt/homebrew/bin/pdftotext", "/opt/homebrew/bin/pdftoppm"]);
    const p = servicePath({
      nodeBin: "/Users/me/node/bin",
      pathEnv: "/Users/me/code/node_modules/.bin:/Users/me/.local/bin:/opt/homebrew/bin:/usr/bin",
      exists: (f) => on.has(f),
    });
    expect(p.split(":")).toEqual([
      "/Users/me/node/bin",
      "/Users/me/.local/bin",
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ]);
  });

  it("rotates big logs by copy-and-truncate and keeps a bounded history", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-logs-"));
    const log = path.join(dir, "worker.log");
    for (let i = 1; i <= 4; i++) {
      fs.writeFileSync(log, `round ${i}\n`.repeat(200));
      expect(rotateLogs(dir, { maxBytes: 1000, keep: 2 })).toEqual(["worker.log"]);
    }
    expect(fs.statSync(log).size).toBe(0); // truncated in place (writers keep their handle)
    expect(fs.readFileSync(`${log}.1`, "utf8")).toContain("round 4");
    expect(fs.readFileSync(`${log}.2`, "utf8")).toContain("round 3");
    expect(fs.existsSync(`${log}.3`)).toBe(false);
    fs.writeFileSync(path.join(dir, "small.log"), "x");
    expect(rotateLogs(dir, { maxBytes: 1000, keep: 2 })).toEqual([]);
  });

  it("keeps the Mac awake only within the working-hours window when enabled", () => {
    const spawned: string[][] = [];
    const fake = (_c: string, a: string[]) => {
      spawned.push(a);
      const e = new EventEmitter() as unknown as ChildProcess & { killed: boolean; exitCode: number | null };
      Object.assign(e, { exitCode: null, killed: false, kill: () => ((e as { killed: boolean }).killed = true) });
      return e;
    };
    const c = new CaffeinateController(fake);
    const at = (h: number) => new Date(Date.UTC(2026, 11, 1, h - 6, 30)); // (h-6):30 UTC = h:00 IST (UTC+5:30)
    const on = { caffeinate: true, startHour: 9, endHour: 21 };
    expect(c.tick(on, at(8))).toBe("unchanged");
    expect(c.tick(on, at(10))).toBe("started");
    expect(spawned[0]).toEqual(["-i", "-s", "-w", String(process.pid)]);
    expect(c.tick(on, at(15))).toBe("unchanged");
    expect(c.tick(on, at(22))).toBe("stopped");
    expect(c.tick({ ...on, caffeinate: false }, at(12))).toBe("unchanged");
    expect(spawned).toHaveLength(1);
  });
});
