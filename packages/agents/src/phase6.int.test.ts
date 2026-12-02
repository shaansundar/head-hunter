import { ActionGateway, type GatewayPolicy } from "@hh/core";
import {
  actionLog,
  approvals,
  closeDb,
  createApproval,
  decideAndApply,
  emails,
  eq,
  expireApprovals,
  expireOverdueTasks,
  getApproval,
  getDb,
  getPool,
  humanTasks,
  jobPostings,
  listNotifications,
  notifications,
  openHumanTask,
  PgGatewayStore,
  patchSetting,
  resolveAndResume,
  stopBoss,
} from "@hh/db";
import { resetTestDb } from "@hh/db/testing";
import { FakeGmail, readOtpEmail, sendGmail, syncGmail } from "@hh/integrations";
import { setAnthropicFactory } from "@hh/llm";
import { MockAnthropic, text } from "@hh/llm/testing/mock-anthropic";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildDigest, renderDigestText, sendDigest } from "./digest";
import { type EmailClassification, onTriaged, triageEmail } from "./triage";

/** A gateway store with the dry-run lock lifted for self-email only (the digest test). */
class LiveSelfEmailStore extends PgGatewayStore {
  override async loadPolicy(): Promise<GatewayPolicy> {
    const p = await super.loadPolicy();
    return { ...p, dryRunEnv: false, dryRunChannels: { ...p.dryRunChannels, self_email: false } };
  }
}

async function queued(name: string) {
  return (
    await getPool().query<{ data: Record<string, unknown> }>(
      "select data from pgboss.job where name = $1 order by created_on",
      [name],
    )
  ).rows.map((r) => r.data);
}

function classification(over: Partial<EmailClassification>): EmailClassification {
  return {
    category: "other",
    confidence: 0.9,
    summary: "s",
    entity: { company: null, roleTitle: null },
    otpCode: null,
    verificationLink: null,
    interviewTimes: [],
    deadline: null,
    doNotContact: false,
    needsAttention: false,
    ...over,
  };
}

describe("phase 6: approvals, notifications, gmail, triage, digest", () => {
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

  it("creates approvals with a frozen snapshot, notifies Telegram, applies decisions and expires stale ones", async () => {
    const payload = { postingId: "p1", company: "Acme", nested: { score: 82 } };
    const a = await createApproval({
      kind: "application",
      title: "Apply: Acme",
      entityRef: { kind: "posting", id: "p1" },
      payload,
      tier: "A",
    });
    payload.nested.score = 10; // mutating the caller's object must not change the snapshot
    expect((await getApproval(a.id))!.payload).toMatchObject({ nested: { score: 82 } });
    const [note] = await listNotifications();
    expect(note).toMatchObject({ kind: "approval", title: "Apply: Acme" });
    expect(await queued("notify")).toEqual([{ notificationId: note!.id, channel: "telegram" }]);

    await decideAndApply(a.id, { status: "approved", via: "telegram" });
    expect(await queued("approval.apply")).toEqual([{ approvalId: a.id }]);
    await expect(decideAndApply(a.id, { status: "rejected", via: "dashboard" })).rejects.toThrow();

    // Telegram off: dashboard only.
    await patchSetting("notifications", (n) => ({ ...n, telegram: false }));
    const old = await createApproval({
      kind: "outreach",
      title: "Email Priya",
      entityRef: { kind: "contact", id: "c1" },
      payload: {},
      expiresInHours: 1,
    });
    expect(await queued("notify")).toHaveLength(1);
    expect(await expireApprovals(new Date(Date.now() + 2 * 3_600_000))).toBe(1);
    expect((await getApproval(old.id))!.status).toBe("expired");
  });

  it("opens a human task, notifies, and resumes the blocked agent run or job when answered; overdue tasks expire", async () => {
    const t = await openHumanTask({
      kind: "question",
      prompt: "What is your notice period?",
      widget: { type: "short_text" },
      blockingJob: { agent: "applicant", runId: "run1", toolUseId: "tu_1" },
    });
    expect(t.status).toBe("notified");
    expect((await listNotifications())[0]).toMatchObject({ kind: "human_task", priority: "high" });
    await resolveAndResume(t.id, { kind: "explain", text: "30 days" });
    expect(await queued("agent.resume")).toEqual([
      { agent: "applicant", runId: "run1", answers: { tu_1: { kind: "explain", text: "30 days" } } },
    ]);

    const j = await openHumanTask({
      kind: "captcha",
      prompt: "Solve the captcha on Acme's form",
      blockingJob: { queue: "package.build", data: { postingId: "p9" } },
    });
    expect((await listNotifications())[0]!.payload).toMatchObject({
      body: expect.stringContaining("Chrome window on the Mac"),
    });
    await resolveAndResume(j.id, { kind: "value", value: "done" });
    expect(await queued("package.build")).toEqual([
      { postingId: "p9", humanTaskId: j.id, humanTaskAnswer: { kind: "value", value: "done" } },
    ]);

    const late = await openHumanTask({ kind: "question", prompt: "Expected CTC?", expiresInMinutes: 5 });
    const expired = await expireOverdueTasks(new Date(Date.now() + 10 * 60_000));
    expect(expired.map((x) => x.id)).toEqual([late.id]);
    const [row] = await getDb().select().from(humanTasks).where(eq(humanTasks.id, late.id));
    expect(row!.status).toBe("expired");
  });

  it("syncs Gmail incrementally, stores each message once, and picks only in-scope mail for triage", async () => {
    const g = new FakeGmail("owner@example.com");
    g.deliver({
      from: "Acme Recruiting <no-reply@greenhouse.io>",
      subject: "Thanks for applying to Acme",
      body: "We received your application.",
    });
    g.deliver({ from: "Deals <promo@shop.example>", subject: "50% off socks", body: "Buy now" });
    const first = await syncGmail(g);
    expect(first.fetched).toBe(2);
    expect(first.toTriage).toHaveLength(1);
    const rows = await getDb().select().from(emails);
    expect(rows.find((r) => r.subject.includes("socks"))!.classification).toBe("out_of_scope");

    // Next sync goes through the History API: only the new message.
    g.deliver({
      from: "Priya <priya@acme.com>",
      subject: "Interview for Data Engineer",
      body: "Could you do a call on Tuesday?",
    });
    const second = await syncGmail(g);
    expect(second).toMatchObject({ fetched: 1 });
    expect(second.toTriage).toHaveLength(1);
    expect((await syncGmail(g)).fetched).toBe(0);
    expect(await getDb().select().from(emails)).toHaveLength(3);
  });

  it("triages an interview invite: classifies, links to the posting, runs effects, alerts, and labels it", async () => {
    const [posting] = await getDb()
      .insert(jobPostings)
      .values({
        companyName: "Acme",
        title: "Senior Data Engineer",
        titleNorm: "senior data engineer",
        fingerprint: "acme-de",
        status: "shortlisted",
      })
      .returning();
    const g = new FakeGmail();
    g.deliver({
      from: "Priya <priya@acme.com>",
      subject: "Interview: Senior Data Engineer",
      body: "Are you free Tue 3 Dec, 4pm IST or Wed 11am IST?",
    });
    const { toTriage } = await syncGmail(g);
    const fx = vi.fn(async () => {});
    onTriaged("interview_invite", fx);
    mock.push(
      text(
        JSON.stringify(
          classification({
            category: "interview_invite",
            summary: "Acme wants to schedule an interview for Senior Data Engineer.",
            entity: { company: "Acme", roleTitle: "Senior Data Engineer" },
            interviewTimes: ["Tue 3 Dec 4pm IST", "Wed 11am IST"],
            needsAttention: true,
          }),
        ),
      ),
    );
    const res = await triageEmail(toTriage[0]!, g);
    expect(res.status).toBe("succeeded");
    expect(res.link).toEqual({ kind: "posting", id: posting!.id });
    const [e] = await getDb().select().from(emails).where(eq(emails.id, toTriage[0]!));
    expect(e).toMatchObject({ classification: "interview_invite", entityRef: { kind: "posting", id: posting!.id } });
    expect(fx).toHaveBeenCalledOnce();
    const [alert] = await listNotifications();
    expect(alert).toMatchObject({ kind: "reply", priority: "high" });
    expect(String((alert!.payload as { body: string }).body)).toContain("Tue 3 Dec 4pm IST");
    expect(g.labels.has("Headhunter/Interview Invite")).toBe(true);
    // The model saw the pursuit list (for linking) in a cached context block, separate from the email.
    const body = mock.messageRequests[0]!.body as { messages: { content: { text: string }[] }[] };
    const blocks = body.messages[0]!.content.map((c) => c.text).join("\n");
    expect(blocks).toContain("- Acme: Senior Data Engineer");
  });

  it("turns recruiter inbound mail into a lead posting", async () => {
    const g = new FakeGmail();
    g.deliver({
      from: "Rahul <rahul@talentfirm.io>",
      subject: "Opportunity: Analytics Engineer at Zeta",
      body: "Hi, I am hiring for an Analytics Engineer role (remote, India).",
    });
    const { toTriage } = await syncGmail(g);
    mock.push(
      text(
        JSON.stringify(
          classification({
            category: "recruiter_inbound",
            entity: { company: "Zeta", roleTitle: "Analytics Engineer" },
            needsAttention: true,
          }),
        ),
      ),
    );
    const res = await triageEmail(toTriage[0]!, null);
    const [lead] = await getDb().select().from(jobPostings).where(eq(jobPostings.lead, true));
    expect(lead).toMatchObject({ companyName: "Zeta", title: "Analytics Engineer" });
    expect(res.link).toEqual({ kind: "posting", id: lead!.id });
  });

  it("sends threaded replies and reads OTP emails", async () => {
    const g = new FakeGmail("owner@example.com");
    const inbound = g.deliver({
      from: "hm@acme.com",
      subject: "Re: Data role",
      body: "Send me your resume",
      messageId: "<x1@acme.com>",
    });
    const sent = await sendGmail(
      g,
      {
        from: "",
        to: "hm@acme.com",
        subject: "Re: Data role",
        text: "Attached.",
        inReplyTo: "<x1@acme.com>",
        references: ["<x1@acme.com>"],
      },
      inbound.threadId,
    );
    expect(sent.threadId).toBe(inbound.threadId);
    expect(g.sent[0]!.decoded).toContain("In-Reply-To: <x1@acme.com>");
    const [out] = await getDb().select().from(emails).where(eq(emails.gmailId, sent.gmailId));
    expect(out).toMatchObject({ direction: "out", threadId: inbound.threadId });

    const since = new Date();
    g.deliver({
      from: "Workday <noreply@myworkday.com>",
      subject: "Verify your account",
      body: "Your verification code is 552901.",
    });
    expect(await readOtpEmail(g, { senderHint: "myworkday.com", since, timeoutMs: 0 })).toMatchObject({
      code: "552901",
    });
    expect(await readOtpEmail(g, { senderHint: "lever.co", since, timeoutMs: 0 })).toBeNull();
  });

  it("builds the digest from real numbers and emails it to the owner through the gateway", async () => {
    await createApproval({
      kind: "application",
      title: "Apply: Acme",
      entityRef: { kind: "posting", id: "p1" },
      payload: {},
      tier: "A",
    });
    await getDb().insert(emails).values({
      gmailId: "g1",
      threadId: "t1",
      direction: "in",
      from: "priya@acme.com",
      to: "owner@example.com",
      subject: "Interview: Data Engineer",
      bodyText: "",
      receivedAt: new Date(),
      classification: "interview_invite",
    });
    const d = await buildDigest();
    expect(d.pendingApprovals).toHaveLength(1);
    expect(d.replies).toHaveLength(1);
    const txt = renderDigestText(d, "http://127.0.0.1:3737");
    expect(txt).toContain("Waiting for you (1)");
    expect(txt).toContain("interview invite: Interview: Data Engineer");

    // Dry-run (the default): logged, not sent.
    const g = new FakeGmail("owner@example.com");
    await sendDigest({
      gateway: new ActionGateway({ store: new PgGatewayStore() }),
      gmail: g,
      webUrl: "http://127.0.0.1:3737",
    });
    expect(g.sent).toHaveLength(0);
    // Self-email live: sent once, idempotent on the date.
    const live = new ActionGateway({ store: new LiveSelfEmailStore() });
    await sendDigest({ gateway: live, gmail: g, webUrl: "http://127.0.0.1:3737" });
    await sendDigest({ gateway: live, gmail: g, webUrl: "http://127.0.0.1:3737" });
    expect(g.sent).toHaveLength(1);
    expect(g.sent[0]!.decoded).toMatch(/^To: owner@example.com$/m);
    const log = await getDb().select().from(actionLog).where(eq(actionLog.actionType, "email.send_self"));
    expect(log.map((l) => [l.status, l.dryRun]).sort()).toEqual(
      expect.arrayContaining([
        ["performed", false],
        ["performed", true],
      ]),
    );
    expect((await getDb().select().from(notifications).where(eq(notifications.kind, "digest"))).length).toBe(3);
    expect(await getDb().select().from(approvals)).toHaveLength(1);
  });
});
