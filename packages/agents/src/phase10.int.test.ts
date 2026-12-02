import {
  actionLog,
  agentRuns,
  applicationEvents,
  applications,
  approvals,
  closeDb,
  contacts,
  costPerApplication,
  decideAndApply,
  eq,
  funnelBySource,
  funnelByTrack,
  getDb,
  getPool,
  getSetting,
  jobPostings,
  jobSightings,
  matches,
  outreachMessages,
  outreachStats,
  outreachThreads,
  safetyCounters,
  scorerAgreementTrend,
  setSetting,
  settings,
  sources,
  stopBoss,
  timeToResponse,
  tracks,
} from "@hh/db";
import { resetTestDb } from "@hh/db/testing";
import { setAnthropicFactory } from "@hh/llm";
import { MockAnthropic, submit, toolUse } from "@hh/llm/testing/mock-anthropic";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyApproval } from "./approvals";
import { channelStats, demoteChannel, demoteOnIncidents, proposeGraduations } from "./autopilot";
import { buildDigest } from "./digest";
import { tripBreaker } from "./linkedin";
import { runSupervisor } from "./supervisor";

const SUPERVISOR = "# A13 Supervisor";
const DAY = 86_400_000;

async function track(title: string) {
  const [t] = await getDb()
    .insert(tracks)
    .values({
      title,
      family: "Data",
      seniority: "IC4",
      status: "active",
      hypothesis: {},
      search: { titles: [title], keywords: ["dbt"], exclude: [], seniorityTerms: [] },
    })
    .returning();
  return t!;
}

let n = 0;
async function posting(sourceId: string, eligibility = "eligible") {
  const [src] = await getDb().select().from(sources).where(eq(sources.id, sourceId));
  const [p] = await getDb()
    .insert(jobPostings)
    .values({
      companyName: `Co${++n}`,
      title: "Data Engineer",
      titleNorm: "data engineer",
      fingerprint: `fp${n}`,
      eligibility,
      status: "scored",
    })
    .returning();
  await getDb()
    .insert(jobSightings)
    .values({ postingId: p!.id, sourceId, sourceType: src!.type, externalId: `x${n}`, url: "https://x", raw: {} });
  return p!;
}

describe("phase 10: analytics, supervisor, autopilot", () => {
  let mock: MockAnthropic;
  beforeEach(async () => {
    await resetTestDb();
    mock = new MockAnthropic();
    setAnthropicFactory(() => mock.client());
  });
  afterEach(() => setAnthropicFactory(undefined));
  afterAll(async () => {
    await stopBoss();
    await closeDb();
  });

  it("analytics reconcile with the raw tables", async () => {
    const t1 = await track("Analytics Engineer");
    const t2 = await track("Data Platform");
    const [gh] = await getDb().insert(sources).values({ type: "greenhouse", key: "acme" }).returning();
    const [rok] = await getDb().insert(sources).values({ type: "remoteok", key: "default" }).returning();
    const now = Date.now();
    // t1: 4 matches (A, A, B, C); t2: 1 match (A). Applications: submitted+responded, submitted, interviewing, packaging.
    const plan: [string, string, string, string | null, number | null][] = [
      [t1.id, gh!.id, "A", "responded", 2],
      [t1.id, gh!.id, "A", "submitted", null],
      [t1.id, rok!.id, "B", "interviewing", 5],
      [t1.id, rok!.id, "C", null, null],
      [t2.id, gh!.id, "A", "packaging", null],
    ];
    const apps: string[] = [];
    for (const [tid, sid, tier, status, respondDays] of plan) {
      const p = await posting(sid);
      const [m] = await getDb()
        .insert(matches)
        .values({ postingId: p.id, trackId: tid, tier, score: 80, eligibility: "eligible", status: "scored" })
        .returning();
      if (!status) continue;
      const submittedAt = new Date(now - 10 * DAY);
      const [a] = await getDb()
        .insert(applications)
        .values({
          postingId: p.id,
          matchId: m!.id,
          trackId: tid,
          status,
          idempotencyKey: `apply:${p.id}`,
          submittedAt: status === "packaging" ? null : submittedAt,
          method: "adapter:greenhouse",
        })
        .returning();
      apps.push(a!.id);
      if (respondDays !== null)
        await getDb()
          .insert(applicationEvents)
          .values({
            applicationId: a!.id,
            type: `status:${status}`,
            at: new Date(submittedAt.getTime() + respondDays * DAY),
          });
      if (status !== "packaging")
        await getDb()
          .insert(agentRuns)
          .values({
            agent: "tailor",
            status: "succeeded",
            model: "m",
            effort: "high",
            costUsd: 0.5,
            entityRef: { kind: "application", id: a!.id },
          });
    }
    await getDb()
      .insert(actionLog)
      .values({
        actionType: "monid.call",
        channel: "monid",
        targetRef: { kind: "application", id: apps[0]! },
        requestedKey: "m1",
        idempotencyKey: "m1",
        status: "performed",
        dryRun: false,
        costUsd: 0.25,
      });

    const ft = (await funnelByTrack()).find((r) => r.key === t1.id)!;
    // An interview counts as a response (the same 2 responses time-to-response finds).
    expect(ft).toMatchObject({
      matched: 4,
      shortlisted: 3,
      packaged: 3,
      applied: 3,
      responded: 2,
      interviewing: 1,
      offers: 0,
    });
    // Cross-check against a raw count.
    const raw = (
      await getPool().query<{ n: number }>(
        "select count(*)::int as n from applications a join matches m on m.id = a.match_id where m.track_id = $1 and a.status in ('submitted','responded','interviewing')",
        [t1.id],
      )
    ).rows[0]!.n;
    expect(ft.applied).toBe(raw);
    const fs = await funnelBySource();
    expect(fs.find((r) => r.source === "greenhouse")).toMatchObject({
      postings: 3,
      tier_a: 3,
      applied: 2,
      responded: 1,
    });
    expect(fs.find((r) => r.source === "remoteok")).toMatchObject({ postings: 2, tier_a: 0, applied: 1, responded: 1 });

    const ttr = await timeToResponse();
    expect(ttr.responses).toBe(2);
    expect(ttr.medianDays).toBeCloseTo(3.5, 1);

    const cost = await costPerApplication();
    expect(cost.applications).toBe(3);
    expect(cost.claudeUsd).toBeCloseTo(1.5);
    expect(cost.monidUsd).toBeCloseTo(0.25);
    expect(cost.perApplication).toBeCloseTo(1.75 / 3);

    // Outreach: 2 email threads to hiring managers (1 replied), 1 LinkedIn; variants A/B.
    const [hm] = await getDb()
      .insert(contacts)
      .values({ companyName: "Co1", fullName: "H M", roleType: "hiring_manager", source: "manual" })
      .returning();
    const [rc] = await getDb()
      .insert(contacts)
      .values({ companyName: "Co1", fullName: "R C", roleType: "recruiter", source: "manual" })
      .returning();
    const th = async (contactId: string, channel: string, status: string, variant: string, kind: string) => {
      const [t] = await getDb().insert(outreachThreads).values({ contactId, channel, status, variant }).returning();
      await getDb()
        .insert(outreachMessages)
        .values({ threadId: t!.id, step: 1, kind, body: "x", status: "sent", variant, idempotencyKey: `k${t!.id}` });
    };
    await th(hm!.id, "email", "replied", "A", "email_cold");
    await th(hm!.id, "email", "active", "B", "email_cold");
    await th(rc!.id, "linkedin", "active", "A", "li_invite");
    const os = await outreachStats();
    expect(os.byChannel).toEqual([
      { channel: "email", threads: 2, sent: 2, replied: 1 },
      { channel: "linkedin", threads: 1, sent: 1, replied: 0 },
    ]);
    expect(os.byVariant.find((v) => v.kind === "email_cold" && v.variant === "A")).toMatchObject({
      sent: 1,
      replied: 1,
    });
    expect(os.hiringManagerEmail).toEqual({ sent: 2, replied: 1 });

    // Scorer agreement: 3 verdicts this week, 2 agree.
    const ms = await getDb().select().from(matches);
    const verdict = async (i: number, v: string) =>
      getDb().update(matches).set({ userVerdict: v, verdictAt: new Date() }).where(eq(matches.id, ms[i]!.id));
    await verdict(0, "approve"); // A → agree
    await verdict(2, "skip"); // B → disagree
    await verdict(3, "skip"); // C → agree
    const trend = await scorerAgreementTrend();
    expect(trend.at(-1)).toMatchObject({ verdicts: 3, agree: 2, pct: 67 });
    expect(await safetyCounters()).toMatchObject({ duplicate_applications: 0, unapproved_sends: 0, linkedin_trips: 0 });
  });

  it("the Supervisor self-tunes only within the SPEC §6.7 limits and proposes the rest; its brief reaches the digest", async () => {
    const t = await track("Analytics Engineer");
    const [src] = await getDb()
      .insert(sources)
      .values({
        type: "greenhouse",
        key: "flaky",
        health: { status: "failing", consecutiveFailures: 4, lastError: "500", lastSuccessAt: null, lastCount: 0 },
      })
      .returning();
    const p = await posting(src!.id);
    const [m] = await getDb()
      .insert(matches)
      .values({ postingId: p.id, trackId: t.id, tier: "A", score: 80, status: "scored" })
      .returning();
    const [stuck] = await getDb()
      .insert(applications)
      .values({ postingId: p.id, matchId: m!.id, trackId: t.id, status: "packaging", idempotencyKey: `apply:${p.id}` })
      .returning();
    await getPool().query("update applications set updated_at = now() - interval '10 hours' where id = $1", [
      stuck!.id,
    ]);
    mock.route(
      SUPERVISOR,
      toolUse("metrics", {}),
      toolUse("list_stuck", {}),
      toolUse("budgets", {}),
      submit({
        brief: "Applied to 0 roles yesterday; one package is stuck; the Greenhouse 'flaky' source keeps failing.",
        priorities: ["Unstick the Acme package", "Watch the failing source"],
        actions: [
          {
            kind: "adjust_track_keywords",
            trackId: t.id,
            add: ["analytics engineering", "semantic layer", "looker", "metrics"],
            remove: [],
            reason: "6 of 8 approvals mention these",
          },
          { kind: "rebalance_thresholds", tierA: 95, tierB: 40, reason: "too many tier A skips" },
          { kind: "requeue_stuck", applicationId: stuck!.id, reason: "packaging for 10 h" },
          { kind: "pause_source", sourceId: src!.id, reason: "4 consecutive failures" },
          {
            kind: "propose",
            action: "retire_track",
            params: { trackId: t.id },
            reason: "0 replies in 30 applications",
          },
        ],
      }),
    );
    const r = await runSupervisor();
    expect(r.status).toBe("succeeded");
    const [tt] = await getDb().select().from(tracks).where(eq(tracks.id, t.id));
    expect((tt!.search as { keywords: string[] }).keywords).toEqual([
      "dbt",
      "analytics engineering",
      "semantic layer",
      "looker",
    ]); // capped at 3 changes
    expect(await getSetting("scoring")).toEqual({ tierA: 80, tierB: 55 }); // ±5 from 75/60
    expect((await getPool().query("select data from pgboss.job where name = 'package.build'")).rows[0].data).toEqual({
      matchId: m!.id,
    });
    expect((await getDb().select().from(sources).where(eq(sources.id, src!.id)))[0]!.enabled).toBe(false);
    // Retiring a track is the owner's call: an approval, applied only when approved.
    const [prop] = await getDb().select().from(approvals).where(eq(approvals.kind, "supervisor"));
    expect(tt!.status).toBe("active");
    await decideAndApply(prop!.id, { status: "approved", via: "dashboard" });
    await applyApproval(prop!.id);
    expect((await getDb().select().from(tracks).where(eq(tracks.id, t.id)))[0]!.status).toBe("retired");
    const [plan] = await getDb().select().from(settings).where(eq(settings.key, "supervisor.plan"));
    expect(plan!.value).toMatchObject({ brief: expect.stringContaining("stuck"), applied: expect.any(Array) });
    expect((await buildDigest()).plan).toContain("one package is stuck");
  });

  it("autopilot graduates after 20 clean approvals and is demoted on incidents", async () => {
    const add = (over: Partial<typeof approvals.$inferInsert> = {}) =>
      getDb()
        .insert(approvals)
        .values({
          kind: "outreach",
          title: "x",
          status: "approved",
          decidedVia: "dashboard",
          decidedAt: new Date(),
          payload: { channel: "email", kind: "email_cold" },
          ...over,
        });
    for (let i = 0; i < 19; i++) await add();
    expect((await channelStats("email_outreach")).eligible).toBe(false);
    await add();
    expect(await channelStats("email_outreach")).toMatchObject({
      approved: 20,
      editRatio: 0,
      qualityRejections: 0,
      eligible: true,
    });
    expect(await proposeGraduations()).toEqual(["email_outreach"]);
    expect(await proposeGraduations()).toEqual([]); // one pending proposal only
    const [prop] = await getDb().select().from(approvals).where(eq(approvals.kind, "autopilot"));
    await decideAndApply(prop!.id, { status: "approved", via: "telegram" });
    await applyApproval(prop!.id);
    expect((await getSetting("channel_modes")).email_outreach).toBe("autopilot");

    // Edits over 10% or a quality rejection block graduation.
    for (let i = 0; i < 3; i++)
      await add({ payload: { channel: "linkedin", kind: "li_invite" }, edits: { text: "edited" } });
    for (let i = 0; i < 17; i++) await add({ payload: { channel: "linkedin", kind: "li_invite" } });
    expect((await channelStats("linkedin_invite")).eligible).toBe(false);
    await add({ kind: "application", payload: {}, status: "rejected", reasonChip: "wrong role" });
    expect((await channelStats("apply")).qualityRejections).toBe(1);

    // Incidents demote: a LinkedIn breaker trip; an uncertain submit.
    const modes = await getSetting("channel_modes");
    await setSetting("channel_modes", { ...modes, linkedin_invite: "autopilot", apply: "autopilot" });
    await tripBreaker("linkedin", "checkpoint");
    expect((await getSetting("channel_modes")).linkedin_invite).toBe("approve");
    await getDb()
      .insert(actionLog)
      .values({
        actionType: "application.submit",
        channel: "apply",
        targetRef: { kind: "application", id: "a1" },
        requestedKey: "apply:p1",
        idempotencyKey: "apply:p1",
        status: "failed_uncertain",
        dryRun: false,
      });
    expect(await demoteOnIncidents()).toEqual(["apply"]);
    expect(await demoteChannel("apply", "again")).toBe(false);
    expect((await safetyCounters()).linkedin_trips).toBe(1);
  });
});
