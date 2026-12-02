import { beforeEach, describe, expect, it, vi } from "vitest";
import { fromIST } from "../time";
import { ActionGateway } from "./gateway";
import { MemoryGatewayStore } from "./memory-store";
import { type ActionRequest, UncertainOutcomeError } from "./types";

// Wednesday 2026-12-02 12:00 IST: inside every default window.
const NOON = fromIST(2026, 12, 2, 12, 0);

function req(over: Partial<ActionRequest> = {}): ActionRequest {
  return {
    type: "application.submit",
    idempotencyKey: "apply:p1",
    target: { kind: "posting", id: "p1" },
    approvalId: "ap1",
    meta: { companyId: "c1" },
    perform: vi.fn(async () => ({ result: "ok", externalId: "x1" })),
    simulate: vi.fn(async () => ({ result: "simulated" })),
    ...over,
  };
}

describe("ActionGateway", () => {
  let store: MemoryGatewayStore;
  let now: Date;
  let gw: ActionGateway;

  beforeEach(() => {
    store = new MemoryGatewayStore();
    store.approvals.set("ap1", { id: "ap1", status: "approved", entityRef: null, expiresAt: null });
    now = NOON;
    gw = new ActionGateway({ store, now: () => now });
  });

  it("performs an approved action and logs it", async () => {
    const r = req();
    const res = await gw.execute(r);
    expect(res.status).toBe("performed");
    expect(r.perform).toHaveBeenCalledOnce();
    expect(store.rows[0]?.status).toBe("performed");
    expect(store.rows[0]?.externalId).toBe("x1");
  });

  it("1. blocks everything when globally paused", async () => {
    store.policy.globalPause = true;
    const r = req();
    const res = await gw.execute(r);
    expect(res).toMatchObject({ status: "blocked", reason: "paused" });
    expect(r.perform).not.toHaveBeenCalled();
    expect(store.rows[0]?.status).toBe("blocked");
  });

  it("1b. blocks LinkedIn actions while the breaker is open, until expired and acknowledged", async () => {
    store.policy.channelModes.linkedin_invite = "autopilot";
    store.policy.breakers.linkedin = {
      tripped: true,
      reason: "checkpoint",
      trippedAt: NOON.toISOString(),
      until: new Date(NOON.getTime() + 72 * 3600_000).toISOString(),
      acknowledged: false,
      consecutiveFailures: 0,
    };
    const invite = () =>
      req({ type: "linkedin.invite", idempotencyKey: `li:${Math.random()}`, meta: { autopilotEligible: true } });
    expect(await gw.execute(invite())).toMatchObject({ status: "blocked", reason: "circuit_open" });
    now = new Date(NOON.getTime() + 73 * 3600_000);
    now = fromIST(2026, 12, 5, 12, 0);
    expect(await gw.execute(invite())).toMatchObject({ status: "blocked", reason: "circuit_open" });
    store.policy.breakers.linkedin!.acknowledged = true;
    expect(await gw.execute(invite())).toMatchObject({ status: "performed" });
  });

  it("2. blocks channels that are off or draft-only", async () => {
    store.policy.channelModes.apply = "off";
    expect(await gw.execute(req())).toMatchObject({ status: "blocked", reason: "channel_off" });
    store.policy.channelModes.apply = "draft";
    expect(await gw.execute(req())).toMatchObject({ status: "blocked", reason: "draft_only" });
  });

  it("3. requires a valid approval in approve mode", async () => {
    expect(await gw.execute(req({ approvalId: null }))).toMatchObject({
      status: "blocked",
      reason: "approval_required",
    });
    expect(await gw.execute(req({ approvalId: "nope" }))).toMatchObject({
      status: "blocked",
      reason: "approval_invalid",
    });
    store.approvals.set("ap2", { id: "ap2", status: "pending", entityRef: null, expiresAt: null });
    expect(await gw.execute(req({ approvalId: "ap2" }))).toMatchObject({
      status: "blocked",
      reason: "approval_invalid",
    });
    store.approvals.set("ap3", { id: "ap3", status: "approved", entityRef: null, expiresAt: new Date(0) });
    expect(await gw.execute(req({ approvalId: "ap3" }))).toMatchObject({
      status: "blocked",
      reason: "approval_invalid",
    });
  });

  it("3b. autopilot skips approval only for eligible items; account creation never", async () => {
    store.policy.channelModes.apply = "autopilot";
    expect(await gw.execute(req({ approvalId: null }))).toMatchObject({ reason: "approval_required" });
    expect(
      await gw.execute(req({ approvalId: null, meta: { companyId: "c1", autopilotEligible: true } })),
    ).toMatchObject({ status: "performed" });
    store.policy.channelModes.account_create = "autopilot";
    expect(
      await gw.execute(
        req({ type: "account.create", idempotencyKey: "acct:1", approvalId: null, meta: { autopilotEligible: true } }),
      ),
    ).toMatchObject({ reason: "approval_required" });
    expect(
      await gw.execute(req({ type: "monid.call", idempotencyKey: "monid:1", approvalId: null, meta: {} })),
    ).toMatchObject({ status: "performed" });
  });

  it("4. enforces daily, weekly, per-company and pacing caps for applications", async () => {
    store.policy.caps.apply = { daily: 2, weekly: 3, perCompany30d: 5, minGapMinutes: 20 };
    expect((await gw.execute(req({ idempotencyKey: "a1" }))).status).toBe("performed");
    const paced = await gw.execute(req({ idempotencyKey: "a2" }));
    expect(paced).toMatchObject({ status: "blocked", reason: "pacing" });
    now = new Date(NOON.getTime() + 21 * 60_000);
    expect((await gw.execute(req({ idempotencyKey: "a2" }))).status).toBe("performed");
    now = new Date(NOON.getTime() + 60 * 60_000);
    expect(await gw.execute(req({ idempotencyKey: "a3" }))).toMatchObject({ reason: "cap_daily" });
    now = fromIST(2026, 12, 3, 12, 0);
    expect((await gw.execute(req({ idempotencyKey: "a3" }))).status).toBe("performed");
    now = fromIST(2026, 12, 4, 12, 0);
    expect(await gw.execute(req({ idempotencyKey: "a4" }))).toMatchObject({ reason: "cap_weekly" });
    // A new week resets the weekly cap.
    now = fromIST(2026, 12, 7, 12, 0);
    expect((await gw.execute(req({ idempotencyKey: "a4" }))).status).toBe("performed");
    store.policy.caps.apply.perCompany30d = 4;
    now = fromIST(2026, 12, 8, 12, 0);
    expect(await gw.execute(req({ idempotencyKey: "a5" }))).toMatchObject({ reason: "cap_company" });
  });

  it("4b. enforces cold-email per-domain caps, follow-up per-thread caps and Monid budget", async () => {
    store.policy.channelModes.email_outreach = "autopilot";
    store.policy.caps.email_cold = { daily: 10, perDomainDaily: 1 };
    const cold = (k: string, domain: string) =>
      req({
        type: "email.send_cold",
        idempotencyKey: k,
        approvalId: null,
        meta: { recipientDomain: domain, autopilotEligible: true },
      });
    expect((await gw.execute(cold("e1", "acme.com"))).status).toBe("performed");
    expect(await gw.execute(cold("e2", "acme.com"))).toMatchObject({ reason: "cap_domain" });
    expect((await gw.execute(cold("e3", "other.com"))).status).toBe("performed");

    store.policy.caps.email_followup = { daily: 10, maxPerThread: 1 };
    const fu = (k: string) =>
      req({
        type: "email.send_followup",
        idempotencyKey: k,
        approvalId: null,
        meta: { threadId: "t1", autopilotEligible: true },
      });
    expect((await gw.execute(fu("f1"))).status).toBe("performed");
    expect(await gw.execute(fu("f2"))).toMatchObject({ reason: "cap_thread" });

    store.policy.caps.monid = { monthlyUsd: 0.5, perCallUsd: 0.25 };
    const monid = (k: string, cost: number) =>
      req({
        type: "monid.call",
        idempotencyKey: k,
        approvalId: null,
        meta: { estimatedCostUsd: cost },
        perform: async () => ({ costUsd: cost }),
      });
    expect(await gw.execute(monid("m0", 0.3))).toMatchObject({ reason: "cap_per_call" });
    expect((await gw.execute(monid("m1", 0.25))).status).toBe("performed");
    expect((await gw.execute(monid("m2", 0.25))).status).toBe("performed");
    expect(await gw.execute(monid("m3", 0.1))).toMatchObject({ reason: "cap_budget" });
  });

  it("4c. enforces LinkedIn invite, message, view and search caps", async () => {
    store.policy.channelModes.linkedin_invite = "autopilot";
    store.policy.caps.linkedin_invite = { daily: 1, weekly: 1 };
    store.policy.caps.linkedin_search = { daily: 1 };
    const inv = (k: string) =>
      req({ type: "linkedin.invite", idempotencyKey: k, approvalId: null, meta: { autopilotEligible: true } });
    expect((await gw.execute(inv("i1"))).status).toBe("performed");
    expect(await gw.execute(inv("i2"))).toMatchObject({ reason: "cap_daily" });
    const search = (k: string) => req({ type: "linkedin.search", idempotencyKey: k, approvalId: null, meta: {} });
    expect((await gw.execute(search("s1"))).status).toBe("performed");
    expect(await gw.execute(search("s2"))).toMatchObject({ reason: "cap_daily" });
  });

  it("5. respects quiet hours and suggests the next window", async () => {
    store.policy.windows.apply = { startHour: 10, endHour: 20 };
    now = fromIST(2026, 12, 2, 22, 0);
    const res = await gw.execute(req());
    expect(res).toMatchObject({ status: "blocked", reason: "quiet_hours" });
    if (res.status === "blocked") expect(res.retryAt?.toISOString()).toBe(fromIST(2026, 12, 3, 10, 0).toISOString());
  });

  it("5a. reading the owner's own LinkedIn profile is not held to the read window; other reads are", async () => {
    store.policy.windows.linkedin_read = { startHour: 9, endHour: 21 };
    now = fromIST(2026, 12, 3, 0, 30);
    const view = (k: string, meta: Record<string, unknown>) =>
      req({ type: "linkedin.profile_view", idempotencyKey: k, approvalId: null, meta: { site: "linkedin", ...meta } });
    expect(await gw.execute(view("v1", {}))).toMatchObject({ status: "blocked", reason: "quiet_hours" });
    expect((await gw.execute(view("v2", { ownProfile: true }))).status).toBe("performed");
    // The flag only covers profile views.
    const search = req({
      type: "linkedin.search",
      idempotencyKey: "s-night",
      approvalId: null,
      meta: { site: "linkedin", ownProfile: true },
    });
    expect(await gw.execute(search)).toMatchObject({ reason: "quiet_hours" });
  });

  it("5b. uses recipient business hours for email", async () => {
    store.policy.channelModes.email_outreach = "autopilot";
    store.policy.windows.email_outreach = { startHour: 9, endHour: 18, days: [1, 2, 3, 4, 5] };
    // 12:00 IST is 07:30 in London: too early.
    const r = req({
      type: "email.send_cold",
      idempotencyKey: "e-london",
      approvalId: null,
      meta: { recipientTz: "Europe/London", autopilotEligible: true },
    });
    expect(await gw.execute(r)).toMatchObject({ reason: "quiet_hours" });
    now = fromIST(2026, 12, 2, 16, 0); // 10:30 London
    expect((await gw.execute(r)).status).toBe("performed");
  });

  it("6. is idempotent: a second call with the same key is a duplicate", async () => {
    const r = req();
    await gw.execute(r);
    now = new Date(NOON.getTime() + 30 * 60_000); // past the pacing gap, so step 6 decides
    const again = await gw.execute(req());
    expect(again.status).toBe("duplicate");
    expect(r.perform).toHaveBeenCalledOnce();
  });

  it("6b. a definite failure frees the key; an uncertain failure blocks retries", async () => {
    const failing = req({ perform: async () => Promise.reject(new Error("form validation error")) });
    expect(await gw.execute(failing)).toMatchObject({ status: "failed", uncertain: false });
    now = new Date(NOON.getTime() + 30 * 60_000);
    expect((await gw.execute(req())).status).toBe("performed");

    const uncertain = req({
      idempotencyKey: "apply:p2",
      perform: async () => Promise.reject(new UncertainOutcomeError("timed out after clicking submit")),
    });
    now = new Date(NOON.getTime() + 60 * 60_000);
    expect(await gw.execute(uncertain)).toMatchObject({ status: "failed", uncertain: true });
    now = new Date(NOON.getTime() + 90 * 60_000);
    expect(await gw.execute(req({ idempotencyKey: "apply:p2" }))).toMatchObject({
      status: "blocked",
      reason: "uncertain_previous_attempt",
    });
  });

  it("7. dry-run simulates without performing, under a separate key namespace", async () => {
    store.policy.dryRunEnv = true;
    const r = req();
    const res = await gw.execute(r);
    expect(res).toMatchObject({ status: "performed", dryRun: true });
    expect(r.perform).not.toHaveBeenCalled();
    expect(r.simulate).toHaveBeenCalledOnce();
    expect(store.rows[0]?.idempotencyKey).toBe("dry:apply:p1");
    // Turning dry-run off later still allows the real action for the same key.
    store.policy.dryRunEnv = false;
    now = new Date(NOON.getTime() + 30 * 60_000);
    const real = req();
    expect((await gw.execute(real)).status).toBe("performed");
    expect(real.perform).toHaveBeenCalledOnce();
  });

  it("7b. per-channel dry-run applies when the env lock is off", async () => {
    store.policy.dryRunChannels.apply = true;
    const r = req();
    expect(await gw.execute(r)).toMatchObject({ status: "performed", dryRun: true });
    expect(r.perform).not.toHaveBeenCalled();
  });

  it("checks run in order: pause wins over a missing approval", async () => {
    store.policy.globalPause = true;
    expect(await gw.execute(req({ approvalId: null }))).toMatchObject({ reason: "paused" });
  });
});
