import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ACTION_TYPES } from "@hh/core";
import {
  actionLog,
  artifacts,
  closeDb,
  createFact,
  eq,
  getDb,
  getPool,
  getSetting,
  setPaused,
  stopBoss,
  storeArtifact,
} from "@hh/db";
import { backupDatabase, listBackups, restoreDatabase } from "@hh/db/backup";
import { resetTestDb } from "@hh/db/testing";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { killSwitchDrill } from "./ops";

const SCRATCH = "headhunter_restore_test";

describe("phase 11: backups and the kill-switch drill", () => {
  beforeEach(async () => {
    await resetTestDb();
  });
  afterAll(async () => {
    await getPool()
      .query(`drop database if exists ${SCRATCH}`)
      .catch(() => {});
    await stopBoss();
    await closeDb();
  });

  it("backs up with pg_dump (+ artifact manifest, keep N) and restores into another database identically", async () => {
    await createFact({ kind: "skill", body: { name: "dbt" }, source: "user_edit" });
    await createFact({ kind: "skill", body: { name: "Snowflake" }, source: "user_edit" });
    const art = await storeArtifact(Buffer.from("%PDF-1.7 backup test"), {
      kind: "resume_pdf",
      mime: "application/pdf",
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hh-backups-"));
    const r1 = await backupDatabase({
      dir,
      keep: 2,
      database: "headhunter_test",
      now: new Date("2026-12-01T00:00:00Z"),
    });
    expect(r1.bytes).toBeGreaterThan(1000);
    const manifest = JSON.parse(fs.readFileSync(r1.manifest, "utf8"));
    expect(manifest.artifacts).toEqual([expect.objectContaining({ id: art.id, sha256: art.sha256, present: true })]);
    await backupDatabase({ dir, keep: 2, database: "headhunter_test", now: new Date("2026-12-02T00:00:00Z") });
    const r3 = await backupDatabase({
      dir,
      keep: 2,
      database: "headhunter_test",
      now: new Date("2026-12-03T00:00:00Z"),
    });
    expect(r3.pruned).toEqual([path.basename(r1.file)]);
    expect(listBackups(dir).map((b) => path.basename(b.file))).toEqual([
      "headhunter_test-20261202-053000.dump",
      "headhunter_test-20261203-053000.dump",
    ]);
    // Same second again: a new name, never an overwrite.
    const again = await backupDatabase({
      dir,
      keep: 5,
      database: "headhunter_test",
      now: new Date("2026-12-03T00:00:00Z"),
    });
    expect(path.basename(again.file)).toBe("headhunter_test-20261203-053000-2.dump");
    fs.rmSync(again.file);
    fs.rmSync(again.file.replace(/\.dump$/, ".artifacts.json"), { force: true });

    await getPool().query(`drop database if exists ${SCRATCH}`);
    await getPool().query(`create database ${SCRATCH}`);
    await restoreDatabase(r3.file, { database: SCRATCH });
    const scratch = new pg.Client({ connectionString: process.env.DATABASE_URL!.replace(/headhunter_test$/, SCRATCH) });
    await scratch.connect();
    try {
      const facts = (await scratch.query("select body->>'name' as name from facts order by created_at")).rows.map(
        (x) => x.name,
      );
      expect(facts).toEqual(["dbt", "Snowflake"]);
      expect((await scratch.query("select count(*)::int as n from artifacts")).rows[0].n).toBe(1);
      const migrations = (await scratch.query("select count(*)::int as n from drizzle.__drizzle_migrations")).rows[0].n;
      expect(migrations).toBeGreaterThanOrEqual(7);
    } finally {
      await scratch.end();
    }
    expect((await getDb().select().from(artifacts).where(eq(artifacts.id, art.id))).length).toBe(1);
  });

  it("the kill-switch drill blocks every outward action type without running it, then restores the pause state", async () => {
    await setPaused(false);
    const r = await killSwitchDrill();
    expect(r.ok).toBe(true);
    expect(r.results.map((x) => x.type)).toEqual([...ACTION_TYPES]);
    expect(r.results.every((x) => x.status === "blocked" && x.reason === "paused" && !x.ran)).toBe(true);
    expect(r.ms).toBeLessThan(60_000);
    expect(await getSetting("global_pause")).toBe(false);
    const logged = await getDb().select().from(actionLog).where(eq(actionLog.blockedReason, "paused"));
    expect(logged).toHaveLength(ACTION_TYPES.length);
    // Already paused: the drill leaves it paused.
    await setPaused(true);
    expect((await killSwitchDrill()).restoredTo).toBe(true);
    expect(await getSetting("global_pause")).toBe(true);
  });
});
