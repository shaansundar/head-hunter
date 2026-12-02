import { ActionGateway, fromIST } from "@hh/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { closeDb, getDb } from "./client";
import { PgGatewayStore } from "./gateway-store";
import { actionLog, approvals } from "./schema";
import { setSetting } from "./settings-repo";
import { resetTestDb } from "./testing";

const NOON = fromIST(2026, 12, 2, 12, 0);

describe("PgGatewayStore", () => {
  beforeEach(async () => {
    await resetTestDb();
    await setSetting("dry_run_channels", {
      apply: false,
      linkedin_invite: false,
      linkedin_dm: false,
      linkedin_read: false,
      email_outreach: false,
      account_create: false,
      monid: false,
      self_email: false,
    });
  });
  afterAll(closeDb);

  it("runs the full gateway against Postgres and computes caps from action_log", async () => {
    const store = new PgGatewayStore();
    const [ap] = await getDb()
      .insert(approvals)
      .values({ kind: "application", payload: {}, status: "approved" })
      .returning();
    let now = NOON;
    const gw = new ActionGateway({ store, now: () => now });
    const run = (key: string) =>
      gw.execute({
        type: "application.submit",
        idempotencyKey: key,
        target: { kind: "posting", id: key },
        approvalId: ap!.id,
        meta: { companyId: "c1" },
        perform: async () => ({ externalId: `ext-${key}` }),
      });
    // HH_DRY_RUN=true in the test env: the env lock wins over per-channel settings.
    const first = await run("apply:p1");
    expect(first).toMatchObject({ status: "performed", dryRun: true });
    const rows = await getDb().select().from(actionLog);
    expect(rows[0]?.idempotencyKey).toBe("dry:apply:p1");
    now = new Date(NOON.getTime() + 30 * 60_000);
    expect((await run("apply:p1")).status).toBe("duplicate");
    expect((await run("apply:p2")).status).toBe("performed");
    now = new Date(NOON.getTime() + 60 * 60_000);
    expect(await run("apply:p3")).toMatchObject({ status: "blocked", reason: "cap_company" });
    const blocked = await getDb().select().from(actionLog).where(eq(actionLog.status, "blocked"));
    expect(blocked).toHaveLength(1);
  });

  it("claims idempotency keys atomically under concurrency", async () => {
    const store = new PgGatewayStore();
    await setSetting("channel_modes", {
      apply: "approve",
      linkedin_invite: "approve",
      linkedin_dm: "approve",
      linkedin_read: "autopilot",
      email_outreach: "approve",
      account_create: "approve",
      monid: "autopilot",
      self_email: "autopilot",
    });
    let performed = 0;
    const gw = new ActionGateway({ store, now: () => NOON });
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        gw.execute({
          type: "monid.call",
          idempotencyKey: "monid:same",
          target: { kind: "contact", id: "c1" },
          meta: { estimatedCostUsd: 0.1 },
          simulate: async () => {
            performed++;
            return { costUsd: 0.1 };
          },
          perform: async () => ({}),
        }),
      ),
    );
    expect(results.filter((r) => r.status === "performed")).toHaveLength(1);
    expect(results.filter((r) => r.status === "duplicate")).toHaveLength(7);
    expect(performed).toBe(1);
  });

  it("blocks everything when paused via settings", async () => {
    await setSetting("global_pause", true);
    const gw = new ActionGateway({ store: new PgGatewayStore(), now: () => NOON });
    const res = await gw.execute({
      type: "monid.call",
      idempotencyKey: "m1",
      target: { kind: "x", id: "1" },
      perform: async () => ({}),
    });
    expect(res).toMatchObject({ status: "blocked", reason: "paused" });
  });
});
