import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BrowserManager } from "@hh/browser";
import { startPracticeRange } from "@hh/browser/testing/range-server";
import { ActionGateway, type GatewayPolicy } from "@hh/core";
import {
  actionLog,
  approvals,
  closeDb,
  contacts,
  decideAndApply,
  ensureApplication,
  eq,
  getDb,
  getPool,
  getSetting,
  outreachMessages,
  outreachThreads,
  PgGatewayStore,
  setApplicationStatus,
  setSetting,
  stopBoss,
  updateApplication,
} from "@hh/db";
import { resetTestDb } from "@hh/db/testing";
import { createMonid, FakeGmail, syncGmail } from "@hh/integrations";
import { setAnthropicFactory } from "@hh/llm";
import { MockAnthropic, type MockMessage, submit, text, toolUse } from "@hh/llm/testing/mock-anthropic";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applyApproval } from "./approvals";
import { applyPattern, findContacts, inferPattern } from "./contacts";
import { acknowledgeBreaker, type LinkedInDeps, sendInvite } from "./linkedin";
import {
  draftOutreach,
  ensureThread,
  followupSweep,
  nextBusinessSlot,
  OPT_OUT,
  sendEmailStep,
  sendLinkedInStep,
  startOutreach,
} from "./outreach";
import { seedSampleCandidate } from "./testing/candidate";
import { triageEmail } from "./triage";

/** Live sends to the practice range / fake Gmail: windows open, dry-run lifted for outreach channels. */
class OutreachStore extends PgGatewayStore {
  override async loadPolicy(): Promise<GatewayPolicy> {
    const p = await super.loadPolicy();
    const windows = Object.fromEntries(
      Object.keys(p.windows).map((k) => [k, { startHour: 0, endHour: 24 }]),
    ) as GatewayPolicy["windows"];
    return {
      ...p,
      dryRunEnv: false,
      dryRunChannels: {
        ...p.dryRunChannels,
        email_outreach: false,
        linkedin_invite: false,
        linkedin_dm: false,
        linkedin_read: false,
        monid: false,
      },
      windows,
    };
  }
}

const FINDER = "# A10 Contact Finder";
const WRITER = "# A11 Outreach Writer";
const AUDITOR = "# A8 Truth Auditor";
const TRIAGE = "# A12 Inbox Triage";
const PASS = () => text(JSON.stringify({ claims: [], verdict: "pass", summary: "ok" }));

type Msg = { role: string; content: string | { type: string; content?: unknown }[] };
const toolResults = (body: Record<string, unknown>) =>
  (body.messages as Msg[]).flatMap((m) =>
    m.role === "user" && Array.isArray(m.content)
      ? m.content
          .filter((b) => b.type === "tool_result")
          .map((b) => (typeof b.content === "string" ? b.content : JSON.stringify(b.content)))
      : [],
  );

function writer(body: Record<string, unknown>): MockMessage {
  const content = JSON.stringify(body.messages);
  const kind = content.match(/Channel: (\w+) \(step (\d)\)/);
  const k = kind?.[1] ?? "email_cold";
  const step = Number(kind?.[2] ?? 1);
  const v = (variant: "A" | "B") => ({
    variant,
    subject: k === "email_cold" ? `Senior Data Engineer application: metrics layer experience (${variant})` : null,
    body:
      k === "li_invite"
        ? `Hi, I applied for the Senior Data Engineer role at Acme. I led the team that shipped a metrics layer for 300+ analysts and would love to connect. (${variant})`
        : k === "li_dm"
          ? "Thanks for connecting! I applied for the Senior Data Engineer role. At Northwind I cut warehouse cost 38% moving 120 Airflow DAGs to dbt. Would a 15-minute chat this week work?"
          : step === 1
            ? "Hi Priya,\n\nI just applied for the Senior Data Engineer role. At Northwind Payments I led a 4-person team that shipped a self-serve metrics layer used by 300+ analysts. Could we talk for 15 minutes about your team's roadmap?"
            : `Hi Priya, a quick follow-up${step === 3 ? " (last one)" : ""}: I also cut warehouse cost 38% by migrating 120 Airflow DAGs to dbt. Happy to share how if useful.`,
    factRefs: ["f_aaa002", "f_aaa001"],
  });
  return text(JSON.stringify({ hook: "metrics layer", variants: [v("A"), v("B")] }));
}

describe("phase 9: outreach", () => {
  let range: Awaited<ReturnType<typeof startPracticeRange>>;
  let b: BrowserManager;
  let mock: MockAnthropic;
  let gmail: FakeGmail;
  let gateway: ActionGateway;
  let li: LinkedInDeps;

  beforeAll(async () => {
    range = await startPracticeRange(3793);
    b = new BrowserManager({
      profileDir: fs.mkdtempSync(path.join(os.tmpdir(), "hh-chrome-")),
      headless: true,
      lock: false,
    });
  });
  beforeEach(async () => {
    await resetTestDb();
    await fetch(`${range.url}/__range/reset`, { method: "POST" });
    gmail = new FakeGmail("priya.raman@example.com");
    gateway = new ActionGateway({ store: new OutreachStore() });
    li = { gateway, browser: b, base: `${range.url}/linkedin` };
    mock = new MockAnthropic();
    setAnthropicFactory(() => mock.client());
    for (let i = 0; i < 30; i++) {
      mock.route(WRITER, writer);
      mock.route(AUDITOR, PASS);
    }
  });
  afterEach(() => setAnthropicFactory(undefined));
  afterAll(async () => {
    await b.close();
    await range.close();
    await stopBoss();
    await closeDb();
  });

  async function submittedApplication() {
    const s = await seedSampleCandidate({
      company: "Acme",
      title: "Senior Data Engineer",
      applyUrl: `${range.url}/linkedin/jobs/view/1001/`,
    });
    await getPool().query("update companies set domain = 'acme.com', hq_region = 'UK' where id = $1", [s.companyId]);
    const { app } = await ensureApplication({ postingId: s.postingId, matchId: s.matchId, trackId: s.trackId });
    for (const st of [
      "packaging",
      "package_ready",
      "pending_approval",
      "approved",
      "queued",
      "in_progress",
      "submitted",
    ] as const)
      await setApplicationStatus(app.id, st);
    await updateApplication(app.id, { submittedAt: new Date() });
    return { ...s, applicationId: app.id };
  }

  it("email patterns and business hours", () => {
    expect(
      inferPattern(
        [
          { name: "Anita Rao", email: "anita.rao@acme.com" },
          { name: "Vikram Iyer", email: "vikram.iyer@acme.com" },
        ],
        "acme.com",
      ),
    ).toEqual({ pattern: "{first}.{last}", support: 2 });
    expect(inferPattern([{ name: "Anita Rao", email: "arao@acme.com" }], "acme.com")!.pattern).toBe("{f}{last}");
    expect(applyPattern("{f}{last}", "Priya Sharma", "acme.com")).toBe("psharma@acme.com");
    expect(applyPattern("{first}.{last}", "José Núñez", "acme.com")).toBe("jose.nunez@acme.com");
    // Monday 00:30 IST → the next Tue–Thu 10:00–16:00 London slot.
    const slot = nextBusinessSlot("Europe/London", new Date("2026-11-30T19:00:00Z"), () => 0);
    expect(slot.toISOString()).toBe("2026-12-01T10:05:00.000Z"); // Tuesday, first slot after the 5-minute lead
  });

  it("A10 finds the hiring team on LinkedIn, guesses an email from the pattern, pays Monid only for tier A, keeps ≤ 2", async () => {
    const s = await submittedApplication();
    await setSetting("monid", {
      endpoints: {
        emailFinder: {
          provider: "hunter",
          endpoint: "/email-finder",
          price: 0.01,
          // As pinned from the live API: parameters go in the query string.
          params: {
            domain: "queryParams",
            full_name: "queryParams",
            first_name: "queryParams",
            last_name: "queryParams",
          },
          defaults: {},
        },
      },
      pinnedAt: new Date().toISOString(),
    });
    const monidCalls: unknown[] = [];
    const monid = createMonid({
      apiKey: "monid_live_test",
      fetch: (async (_u: string, init?: RequestInit) => {
        monidCalls.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({
            runId: "01R",
            provider: "hunter",
            endpoint: "/email-finder",
            status: "COMPLETED",
            output: { data: { email: "rahul.menon@acme.com", status: "valid" } },
            providerResponse: { httpStatus: 200 },
            cost: { value: 0.01, currency: "USD" },
          }),
        );
      }) as typeof fetch,
    });
    mock.route(
      FINDER,
      toolUse("get_application", {}),
      toolUse("linkedin_hiring_team", { job_url: `${range.url}/linkedin/jobs/view/1001/` }),
      toolUse("email_patterns", {
        domain: "acme.com",
        known: [{ name: "Anita Rao", email: "anita.rao@acme.com" }],
        full_name: "Priya Sharma",
      }),
      toolUse("monid_find_email", { full_name: "Rahul Menon", domain: "acme.com" }),
      toolUse("upsert_contact", {
        full_name: "Priya Sharma",
        title: "Engineering Manager, Data Platform at Acme",
        role_type: "hiring_manager",
        linkedin_url: `${range.url}/linkedin/in/priya-sharma-acme/`,
        email: "priya.sharma@acme.com",
        email_status: "guessed",
        email_source: "pattern",
        location: null,
        source: "linkedin_hiring_team",
        relevance: 0.95,
        reason: "job poster, leads the team",
      }),
      toolUse("upsert_contact", {
        full_name: "Rahul Menon",
        title: "Senior Technical Recruiter at Acme",
        role_type: "recruiter",
        linkedin_url: `${range.url}/linkedin/in/rahul-menon-acme/`,
        email: "rahul.menon@acme.com",
        email_status: "verified",
        email_source: "monid",
        location: null,
        source: "linkedin_hiring_team",
        relevance: 0.8,
        reason: "recruiter on the hiring team",
      }),
      toolUse("upsert_contact", {
        full_name: "Anita Rao",
        title: "Head of Data at Acme",
        role_type: "peer",
        linkedin_url: null,
        email: "anita.rao@acme.com",
        email_status: "verified",
        email_source: "website",
        location: null,
        source: "team_page",
        relevance: 0.4,
        reason: "leads data",
      }),
      (body) => {
        const ids = toolResults(body).flatMap((r) => [...r.matchAll(/"contactId":"([^"]+)"/g)].map((m) => m[1]!));
        return submit({
          contacts: ids.map((id, i) => ({
            contactId: id,
            roleType: (["hiring_manager", "recruiter", "peer"] as const)[i]!,
            relevance: [0.95, 0.8, 0.4][i]!,
            reason: "x",
          })),
          notes: "",
        });
      },
    );
    const r = await findContacts(s.applicationId, { gateway, linkedin: li, monid, mx: async () => true });
    expect(r.status).toBe("succeeded");
    const team = JSON.parse(toolResults(mock.requestsFor(FINDER)[2]!.body).at(-1)!);
    expect(team.people.map((p: { name: string }) => p.name)).toEqual(["Priya Sharma", "Rahul Menon"]);
    const guess = JSON.parse(toolResults(mock.requestsFor(FINDER)[3]!.body).at(-1)!);
    expect(guess).toMatchObject({ mx: true, guess: "priya.sharma@acme.com", status: "guessed" });
    expect(monidCalls).toEqual([
      {
        provider: "hunter",
        endpoint: "/email-finder",
        input: {
          queryParams: { domain: "acme.com", full_name: "Rahul Menon", first_name: "rahul", last_name: "menon" },
        },
      },
    ]);
    const [mc] = await getDb().select().from(actionLog).where(eq(actionLog.actionType, "monid.call"));
    expect(mc).toMatchObject({ status: "performed", dryRun: false, costUsd: 0.01 });
    expect(r.chosen).toHaveLength(2);
    const people = await getDb().select().from(contacts);
    expect(people.find((p) => p.fullName === "Priya Sharma")!.linkedinUrl).toBe(
      `${range.url}/linkedin/in/priya-sharma-acme/`,
    );
  }, 120_000);

  it("email: drafted, audited, approved with an edit, sent in a thread; the +4-day follow-up threads; a reply cancels the rest", async () => {
    const s = await submittedApplication();
    const [c] = await getDb()
      .insert(contacts)
      .values({
        companyId: s.companyId,
        companyName: "Acme",
        fullName: "Priya Sharma",
        title: "Engineering Manager",
        roleType: "hiring_manager",
        email: "priya.sharma@acme.com",
        emailStatus: "verified",
        source: "manual",
      })
      .returning();
    const created = await startOutreach(s.applicationId, [c!.id], { linkedinReady: false });
    expect(created).toHaveLength(1);
    const [m1] = await getDb().select().from(outreachMessages);
    expect(m1).toMatchObject({ kind: "email_cold", step: 1, status: "pending_approval" });
    expect(m1!.body).toContain(OPT_OUT);
    const [ap] = await getDb().select().from(approvals).where(eq(approvals.kind, "outreach"));
    expect(ap!.payload).toMatchObject({
      channel: "email",
      contactName: "Priya Sharma",
      subject: expect.stringContaining("Senior Data Engineer"),
    });
    // Approve with an edit: it becomes the body and a style-edit sample.
    const edited = `${m1!.body.replace("Could we talk", "Would you be open to talking")}`;
    await decideAndApply(ap!.id, { status: "approved", via: "dashboard", edits: { text: edited } });
    await applyApproval(ap!.id);
    const [sched] = await getDb().select().from(outreachMessages);
    expect(sched).toMatchObject({ status: "scheduled", body: edited });
    expect((await getSetting("style_edits")).filter((e) => e.kind === "outreach")).toHaveLength(1);
    expect((await getPool().query("select data from pgboss.job where name = 'outreach.send.email'")).rows).toHaveLength(
      1,
    );

    expect(await sendEmailStep(sched!.id, { gateway, gmail })).toMatchObject({ status: "sent" });
    const [t] = await getDb().select().from(outreachThreads);
    expect(t!.gmailThreadId).toBeTruthy();
    expect(gmail.sent[0]!.decoded).toMatch(/^To: priya\.sharma@acme\.com$/m);
    expect((await getDb().select().from(contacts).where(eq(contacts.id, c!.id)))[0]!.lastContactedAt).toBeTruthy();
    expect(await sendEmailStep(sched!.id, { gateway, gmail })).toMatchObject({ status: "skipped" });

    // +5 days: follow-up 1 is drafted, approved and sent in the same thread with In-Reply-To.
    expect(
      (await followupSweep({ gateway, gmail }, { channels: ["email"], now: new Date(Date.now() + 2 * 86_400_000) }))
        .followups,
    ).toBe(0);
    expect(
      (await followupSweep({ gateway, gmail }, { channels: ["email"], now: new Date(Date.now() + 5 * 86_400_000) }))
        .followups,
    ).toBe(1);
    const m2 = (await getDb().select().from(outreachMessages).where(eq(outreachMessages.step, 2)))[0]!;
    expect(m2.subject).toMatch(/^Re: Senior Data Engineer application/);
    await decideAndApply(m2.approvalId!, { status: "approved", via: "telegram" });
    await applyApproval(m2.approvalId!);
    expect(await sendEmailStep(m2.id, { gateway, gmail })).toMatchObject({ status: "sent" });
    const firstId = (await getDb().select().from(outreachMessages).where(eq(outreachMessages.step, 1)))[0]!.audit as {
      messageIdHeader: string;
    };
    expect(gmail.sent[1]!.decoded).toContain(`In-Reply-To: ${firstId.messageIdHeader}`);
    expect(gmail.sent[1]!.threadId).toBe(t!.gmailThreadId);

    // The reply arrives in the thread: triage links it to the outreach thread and cancels step 3.
    gmail.deliver({
      from: "Priya Sharma <priya.sharma@acme.com>",
      subject: "Re: Senior Data Engineer application",
      body: "Happy to chat, how about Thursday?",
      threadId: t!.gmailThreadId!,
    });
    const { toTriage } = await syncGmail(gmail);
    mock.route(
      TRIAGE,
      text(
        JSON.stringify({
          category: "reply_positive",
          confidence: 0.9,
          summary: "Wants to chat.",
          entity: { company: "Acme", roleTitle: null },
          otpCode: null,
          verificationLink: null,
          interviewTimes: [],
          deadline: null,
          doNotContact: false,
          needsAttention: true,
        }),
      ),
    );
    const tr = await triageEmail(toTriage.at(-1)!, gmail);
    expect(tr.link).toEqual({ kind: "outreach_thread", id: t!.id });
    expect((await getDb().select().from(outreachThreads))[0]!.status).toBe("replied");
    expect(
      (await followupSweep({ gateway, gmail }, { channels: ["email"], now: new Date(Date.now() + 12 * 86_400_000) }))
        .followups,
    ).toBe(0);
  }, 120_000);

  it("opt-out: 'no thanks' sets do-not-contact and cancels every open thread with that person", async () => {
    const s = await submittedApplication();
    const [c] = await getDb()
      .insert(contacts)
      .values({
        companyId: s.companyId,
        companyName: "Acme",
        fullName: "Priya Sharma",
        roleType: "hiring_manager",
        email: "priya.sharma@acme.com",
        emailStatus: "verified",
        linkedinUrl: `${range.url}/linkedin/in/priya-sharma-acme/`,
        source: "manual",
      })
      .returning();
    const email = await ensureThread(c!.id, s.applicationId, "email");
    const liThread = await ensureThread(c!.id, s.applicationId, "linkedin");
    const m = (await draftOutreach(email.id, 1, "email_cold"))!;
    await decideAndApply(m.approvalId!, { status: "approved", via: "dashboard" });
    await applyApproval(m.approvalId!);
    await sendEmailStep(m.id, { gateway, gmail });
    const pendingLi = (await draftOutreach(liThread.id, 1, "li_invite"))!;
    const threadId = (await getDb().select().from(outreachThreads).where(eq(outreachThreads.id, email.id)))[0]!
      .gmailThreadId!;
    gmail.deliver({
      from: "priya.sharma@acme.com",
      subject: "Re: hi",
      body: "No thanks, please remove me from your list.",
      threadId,
    });
    const { toTriage } = await syncGmail(gmail);
    mock.route(
      TRIAGE,
      text(
        JSON.stringify({
          category: "reply_negative",
          confidence: 0.95,
          summary: "Opted out.",
          entity: { company: "Acme", roleTitle: null },
          otpCode: null,
          verificationLink: null,
          interviewTimes: [],
          deadline: null,
          doNotContact: true,
          needsAttention: false,
        }),
      ),
    );
    await triageEmail(toTriage.at(-1)!, gmail);
    expect((await getDb().select().from(contacts).where(eq(contacts.id, c!.id)))[0]!.doNotContact).toBe(true);
    expect(
      (await getDb().select().from(outreachMessages).where(eq(outreachMessages.id, pendingLi.id)))[0]!.status,
    ).toBe("cancelled");
    const [ap] = await getDb().select().from(approvals).where(eq(approvals.id, pendingLi.approvalId!));
    expect(ap!.status).toBe("skipped");
    expect(await draftOutreach(liThread.id, 2, "li_dm")).toBeNull();
  }, 120_000);

  it("LinkedIn: invite with a note within quota, acceptance seen on the next sweep, DM, and stale invites withdrawn", async () => {
    const s = await submittedApplication();
    const [c] = await getDb()
      .insert(contacts)
      .values({
        companyId: s.companyId,
        companyName: "Acme",
        fullName: "Priya Sharma",
        roleType: "hiring_manager",
        linkedinUrl: `${range.url}/linkedin/in/priya-sharma-acme/`,
        source: "manual",
      })
      .returning();
    await startOutreach(s.applicationId, [c!.id], { linkedinReady: true });
    const [inv] = await getDb().select().from(outreachMessages);
    expect(inv).toMatchObject({ kind: "li_invite", status: "pending_approval" });
    expect(inv!.body.length).toBeLessThanOrEqual(300);
    await decideAndApply(inv!.approvalId!, { status: "approved", via: "dashboard" });
    await applyApproval(inv!.approvalId!);
    expect(await sendLinkedInStep(inv!.id, { gateway, linkedin: li })).toMatchObject({ status: "sent" });
    expect(range.linkedin.get("priya-sharma-acme")).toMatchObject({ status: "pending", note: inv!.body });
    expect((await getDb().select().from(outreachThreads))[0]).toMatchObject({ inviteStatus: "pending" });

    // Not yet accepted: nothing. Accepted: a DM draft.
    expect((await followupSweep({ gateway, linkedin: li }, { channels: ["linkedin"] })).accepted).toBe(0);
    await fetch(`${range.url}/__range/linkedin/accept`, {
      method: "POST",
      body: new URLSearchParams({ slug: "priya-sharma-acme" }),
    });
    expect((await followupSweep({ gateway, linkedin: li }, { channels: ["linkedin"] })).accepted).toBe(1);
    const dm = (await getDb().select().from(outreachMessages).where(eq(outreachMessages.kind, "li_dm")))[0]!;
    await decideAndApply(dm.approvalId!, { status: "approved", via: "telegram" });
    await applyApproval(dm.approvalId!);
    expect(await sendLinkedInStep(dm.id, { gateway, linkedin: li })).toMatchObject({ status: "sent" });
    expect(range.linkedin.get("priya-sharma-acme")!.messages[0]).toContain("Thanks for connecting");

    // A stale pending invite (> 21 days) is withdrawn.
    const [c2] = await getDb()
      .insert(contacts)
      .values({
        companyName: "Acme",
        fullName: "Rahul Menon",
        roleType: "recruiter",
        linkedinUrl: `${range.url}/linkedin/in/rahul-menon-acme/`,
        source: "manual",
      })
      .returning();
    const t2 = await ensureThread(c2!.id, s.applicationId, "linkedin");
    const r = await sendInvite(li, {
      contactId: c2!.id,
      profileUrl: c2!.linkedinUrl!,
      note: null,
      approvalId: null,
      autopilotEligible: true,
    });
    expect(r.status).toBe("blocked"); // invites need approval in approve mode
    await fetch(`${range.url}/linkedin/__invite`, {
      method: "POST",
      body: new URLSearchParams({ slug: "rahul-menon-acme", note: "" }),
    });
    await getDb()
      .insert(outreachMessages)
      .values({
        threadId: t2.id,
        step: 1,
        kind: "li_invite",
        body: "",
        status: "sent",
        idempotencyKey: `li-invite:${c2!.id}`,
        sentAt: new Date(Date.now() - 22 * 86_400_000),
      });
    await getDb()
      .update(outreachThreads)
      .set({ inviteStatus: "pending", inviteSentAt: new Date(Date.now() - 22 * 86_400_000) })
      .where(eq(outreachThreads.id, t2.id));
    expect((await followupSweep({ gateway, linkedin: li }, { channels: ["linkedin"] })).withdrawn).toBe(1);
    expect(range.linkedin.get("rahul-menon-acme")!.status).toBe("none");
  }, 180_000);

  it("a checkpoint page trips the LinkedIn breaker: 72 h pause, blocked until acknowledged and expired", async () => {
    const [c] = await getDb()
      .insert(contacts)
      .values({
        companyName: "Acme",
        fullName: "Check Point",
        roleType: "peer",
        linkedinUrl: `${range.url}/linkedin/in/checkpoint-trap-acme/`,
        source: "manual",
      })
      .returning();
    const t = await ensureThread(c!.id, null, "linkedin");
    const [m] = await getDb()
      .insert(outreachMessages)
      .values({
        threadId: t.id,
        step: 1,
        kind: "li_invite",
        body: "",
        status: "scheduled",
        idempotencyKey: `li-invite:${c!.id}`,
      })
      .returning();
    const policy = await getSetting("channel_modes");
    await setSetting("channel_modes", { ...policy, linkedin_invite: "autopilot" });
    const r = await sendInvite(li, {
      contactId: c!.id,
      profileUrl: c!.linkedinUrl!,
      note: null,
      approvalId: null,
      messageId: m!.id,
      autopilotEligible: true,
    });
    expect(r.status).toBe("failed");
    const br = (await getSetting("breakers")).linkedin!;
    expect(br).toMatchObject({ tripped: true, acknowledged: false, reason: expect.stringContaining("checkpoint") });
    expect(new Date(br.until!).getTime() - Date.now()).toBeGreaterThan(71 * 3600_000);
    const alert = (await getPool().query("select title from notifications where priority = 'high'")).rows.map(
      (x) => x.title,
    );
    expect(alert).toContain("linkedin paused for 72 h");
    // Everything LinkedIn is now blocked, reads included.
    const again = await sendInvite(li, {
      contactId: c!.id,
      profileUrl: `${range.url}/linkedin/in/priya-sharma-acme/`,
      note: null,
      approvalId: null,
      messageId: m!.id,
      autopilotEligible: true,
    });
    expect(again).toMatchObject({ status: "blocked", reason: "circuit_open" });
    // Acknowledged but not expired: still blocked. Expired + acknowledged: closed.
    await acknowledgeBreaker("linkedin");
    expect(
      (
        await sendInvite(li, {
          contactId: c!.id,
          profileUrl: `${range.url}/linkedin/in/priya-sharma-acme/`,
          note: null,
          approvalId: null,
          messageId: m!.id,
          autopilotEligible: true,
        })
      ).status,
    ).toBe("blocked");
    const b2 = await getSetting("breakers");
    await setSetting("breakers", {
      ...b2,
      linkedin: { ...b2.linkedin!, until: new Date(Date.now() - 1000).toISOString() },
    });
    expect((await acknowledgeBreaker("linkedin"))!.tripped).toBe(false);
    // The trip was an incident: invites left autopilot (Phase 10). Sends resume once autopilot is granted again.
    expect((await getSetting("channel_modes")).linkedin_invite).toBe("approve");
    await setSetting("channel_modes", { ...(await getSetting("channel_modes")), linkedin_invite: "autopilot" });
    expect(
      (
        await sendInvite(li, {
          contactId: c!.id,
          profileUrl: `${range.url}/linkedin/in/priya-sharma-acme/`,
          note: null,
          approvalId: null,
          messageId: m!.id,
          autopilotEligible: true,
        })
      ).status,
    ).toBe("performed");
  }, 120_000);
});
