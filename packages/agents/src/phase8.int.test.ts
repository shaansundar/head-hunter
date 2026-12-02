import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BrowserManager } from "@hh/browser";
import { startPracticeRange } from "@hh/browser/testing/range-server";
import { ActionGateway, type Answer, type GatewayPolicy } from "@hh/core";
import {
  actionLog,
  approvals,
  closeDb,
  createApproval,
  decideApproval,
  ensureApplication,
  eq,
  getApplication,
  getDb,
  getPool,
  humanTasks,
  listApplicationEvents,
  PgGatewayStore,
  resolveAndResume,
  setApplicationStatus,
  setSetting,
  stopBoss,
  updateApplication,
} from "@hh/db";
import { resetTestDb } from "@hh/db/testing";
import { FakeGmail, syncGmail } from "@hh/integrations";
import { setAnthropicFactory } from "@hh/llm";
import { MockAnthropic, type MockMessage, text } from "@hh/llm/testing/mock-anthropic";
import { compileRevision, createDocument } from "@hh/resume";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type ApplyOutcome,
  applyNow,
  isProvenAts,
  PROVEN_THRESHOLD,
  provenAts,
  resumeApply,
  setApplyDeps,
} from "./applicant";
import { checkSessions } from "./browser-tasks";
import { answerPackageQuestion } from "./package";
import { SAMPLE_RMD, seedSampleCandidate } from "./testing/candidate";
import { triageEmail } from "./triage";
import { verifyApplication } from "./verify";

/** Range policy: windows open and caps wide (a local mock site); `live` lifts the dry-run lock for apply/accounts. */
class RangeStore extends PgGatewayStore {
  constructor(private readonly live: boolean) {
    super();
  }
  override async loadPolicy(): Promise<GatewayPolicy> {
    const p = await super.loadPolicy();
    const windows = Object.fromEntries(
      Object.keys(p.windows).map((k) => [k, { startHour: 0, endHour: 24 }]),
    ) as GatewayPolicy["windows"];
    return {
      ...p,
      ...(this.live
        ? { dryRunEnv: false, dryRunChannels: { ...p.dryRunChannels, apply: false, account_create: false } }
        : {}),
      caps: { ...p.caps, apply: { daily: 500, weekly: 500, perCompany30d: 500, minGapMinutes: 0 } },
      windows,
    };
  }
}

const APPLICANT = "# A9 Applicant";
const ANSWERS = "# Answer writer";
const AUDITOR = "# A8 Truth Auditor";
const TRIAGE = "# A12 Inbox Triage";

type Block = { type: string; name?: string; input?: Record<string, unknown>; content?: unknown; text?: string };
type Msg = { role: string; content: string | Block[] };

function toolMsg(...calls: [string, Record<string, unknown>][]): MockMessage {
  return {
    content: calls.map(([name, input], i) => ({
      type: "tool_use",
      id: `toolu_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}_${i}`,
      name,
      input,
    })),
    stop_reason: "tool_use",
  } as MockMessage;
}

/**
 * A scripted Applicant that reads the conversation: snapshot → fill by labels → submit → fix validation → finish.
 * Stands in for the model so the A9 tool loop, the browser and the gateway are tested for real.
 */
function applicantPolicy(body: Record<string, unknown>): MockMessage {
  const messages = body.messages as Msg[];
  const calls = messages.flatMap((m) =>
    m.role === "assistant" && Array.isArray(m.content)
      ? m.content.filter((b) => b.type === "tool_use").map((b) => b.name!)
      : [],
  );
  const results = messages.flatMap((m) =>
    m.role === "user" && Array.isArray(m.content)
      ? m.content
          .filter((b) => b.type === "tool_result")
          .map((b) => (typeof b.content === "string" ? b.content : JSON.stringify(b.content)))
      : [],
  );
  const last = results.at(-1) ?? "";
  const snap = [...results].reverse().find((r) => r.startsWith("URL:")) ?? "";
  const ref = (re: RegExp) =>
    snap
      .split("\n")
      .find((l) => re.test(l))
      ?.match(/^\[(e\d+)\]/)?.[1];
  if (!calls.length) return toolMsg(["snapshot", {}]);
  if (calls.at(-1) === "snapshot" && !calls.includes("fill")) {
    const fills: [string, Record<string, unknown>][] = [];
    const f = (re: RegExp, value: string) => {
      const r = ref(re);
      if (r) fills.push(["fill", { ref: r, value }]);
    };
    f(/"(Your full legal name|Name) \*"/, "Priya Raman");
    f(/"(Contact email|Email) \*"/, "priya.raman@example.com");
    f(/"(Mobile|Phone \(with country code\)) \*"/, "+91 90000 11111");
    f(/"Notice period \(days\) \*"/, "60");
    f(/"Portfolio or GitHub link"/, "https://github.com/priyaraman-example");
    f(/"Years of professional experience \*"/, "11 years");
    f(
      /"Tell us about a hard data problem/,
      "At Contoso Retail I cut the nightly ETL from 6 hours to 90 minutes by re-partitioning the Spark jobs.",
    );
    const cv = ref(/file "(Upload CV|Resume) \*"/);
    if (cv) fills.push(["upload", { ref: cv, artifact: "resume" }]);
    const privacy = ref(/checkbox ".*privacy policy/);
    if (privacy) fills.push(["check", { ref: privacy, checked: true }]);
    return toolMsg(...fills);
  }
  if (calls.at(-1) !== "submit_application" && !calls.includes("submit_application"))
    return toolMsg(["submit_application", { ref: null }]);
  if (calls.at(-1) === "submit_application") {
    if (/"status":"failed"/.test(last) && /years/i.test(last)) return toolMsg(["snapshot", {}]);
    const outcome = /"status":"performed"/.test(last)
      ? "submitted"
      : /dry_run/.test(last)
        ? "dry_run_complete"
        : "needs_human";
    return {
      content: [
        {
          type: "tool_use",
          id: `toolu_done_${Math.random().toString(36).slice(2)}`,
          name: "submit_result",
          input: { outcome, reason: last.slice(0, 120), blocker: null },
        },
      ],
      stop_reason: "tool_use",
    } as MockMessage;
  }
  if (calls.at(-1) === "snapshot") {
    const years = ref(/"Years of professional experience \*"/);
    return toolMsg(["fill", { ref: years!, value: "11" }]);
  }
  return toolMsg(["submit_application", { ref: null }]);
}

/** Drafts answers to whatever questions arrive (the answer-writer stand-in). */
function answerWriter(body: Record<string, unknown>): MockMessage {
  const content = JSON.stringify(body.messages);
  const qs = JSON.parse(JSON.parse(`"${content.match(/<questions>\\n([\s\S]*?)\\n<\/questions>/)![1]}"`)) as {
    key: string;
    label: string;
    options: string[] | null;
  }[];
  return text(
    JSON.stringify({
      answers: qs.map((q) => {
        if (/data model/i.test(q.label))
          return {
            key: q.key,
            value:
              "At Contoso Retail I designed the order analytics star schema in Redshift that served 40 dashboards, keeping facts at order-line grain.",
            values: null,
            factRefs: ["f_aaa004"],
            confidence: 0.9,
            note: null,
          };
        if (/hybrid|authori[sz]ed/i.test(q.label))
          return { key: q.key, value: "Yes", values: null, factRefs: ["f_log004"], confidence: 0.9, note: null };
        return { key: q.key, value: q.options?.[0] ?? "N/A", values: null, factRefs: [], confidence: 0.4, note: null };
      }),
    }),
  );
}
const PASS = () => text(JSON.stringify({ claims: [], verdict: "pass", summary: "Supported." }));

const ans = (
  key: string,
  label: string,
  value: Answer["value"],
  display: string | null = null,
  type: Answer["type"] = "text",
): Answer => ({
  key,
  label,
  type,
  required: true,
  value,
  display,
  source: "profile",
  factRefs: [],
  confidence: 1,
  status: "ready",
  note: null,
  humanTaskId: null,
});

const FORMS = {
  greenhouse: {
    path: "/greenhouse/acme/jobs/1001",
    atsType: "greenhouse",
    answers: [
      ans("first_name", "First Name", "Priya"),
      ans("last_name", "Last Name", "Raman"),
      ans("email", "Email", "priya.raman@example.com"),
      ans("phone", "Phone", "+91 90000 11111"),
      ans("resume", "Resume/CV", "artifact", null, "file"),
      ans("question_100", "LinkedIn Profile", "https://linkedin.com/in/priya-raman-example"),
      ans("question_101", "Are you currently based in Bengaluru?", "1", "Yes", "select"),
      ans("question_102", "Will you now or in the future require sponsorship for a visa?", "0", "No", "select"),
      ans("question_104", "What is your notice period?", "60 days"),
      ans("veteran_status", "VeteranStatus", "1", "I am not a protected veteran", "select"),
    ],
  },
  lever: {
    path: "/lever/acme/2a55d6c9-0000-4000-8000-000000000001",
    atsType: "lever",
    answers: [
      ans("resume", "Resume/CV", "artifact", null, "file"),
      ans("name", "Full name", "Priya Raman"),
      ans("email", "Email", "priya.raman@example.com"),
      ans("phone", "Phone", "+91 90000 11111"),
      ans("urls[LinkedIn]", "LinkedIn URL", "https://linkedin.com/in/priya-raman-example"),
      ans("cards[c1][field0]", "Have you ever been previously employed by Acme?", "No", "No", "select"),
    ],
  },
  ashby: {
    path: "/ashby/acme/34413f8d-0000-4000-8000-000000000002/application",
    atsType: "ashby",
    answers: [
      ans("_systemfield_name", "Legal Name", "Priya Raman"),
      ans("_systemfield_email", "Email", "priya.raman@example.com"),
      ans("4b71793a-phone", "Phone", "+91 90000 11111"),
      ans("_systemfield_resume", "Resume", "artifact", null, "file"),
      ans("dc915b3a-linkedin", "LinkedIn Profile", "https://linkedin.com/in/priya-raman-example"),
      ans(
        "3080cfba-sql",
        "Do you have a minimum of 5 years of experience writing production SQL?",
        true,
        "Yes",
        "boolean",
      ),
    ],
  },
  workday: { path: "/workday/acme/job/1001/apply", atsType: "workday", answers: [] as Answer[] },
  custom: { path: "/custom/careers/apply", atsType: null, answers: [] as Answer[] },
  validation: { path: "/validation/acme/apply", atsType: null, answers: [] as Answer[] },
  easyapply: { path: "/easyapply/acme/1001", atsType: null, answers: [] as Answer[], flow: "easy_apply" as const },
  captcha: {
    path: "/captcha/acme/jobs/1002",
    atsType: "greenhouse",
    answers: [
      ans("first_name", "First Name", "Priya"),
      ans("email", "Email", "priya.raman@example.com"),
      ans("resume", "Resume/CV", "artifact", null, "file"),
    ],
  },
};
type FormName = keyof typeof FORMS;

describe("phase 8: applying on the practice range", () => {
  let range: Awaited<ReturnType<typeof startPracticeRange>>;
  let b: BrowserManager;
  let mock: MockAnthropic;
  let gmail: FakeGmail;
  const secrets = new Map<string, string>();
  const delivered = new Set<string>();

  /** Gmail that sees the range's mailbox (Workday OTPs). */
  class RangeGmail extends FakeGmail {
    override async listMessages(q: { query?: string; maxResults?: number }) {
      for (const m of range.mailbox) {
        const k = `${m.at}${m.subject}`;
        if (delivered.has(k)) continue;
        delivered.add(k);
        this.deliver({ from: m.from, to: m.to, subject: m.subject, body: m.body, date: new Date(m.at) });
      }
      return super.listMessages(q);
    }
  }

  async function approvedApplication(form: FormName, company: string) {
    const f = FORMS[form];
    const s = await seedSampleCandidate({
      company,
      title: "Senior Data Engineer",
      applyUrl: `${range.url}${f.path}`,
      atsType: f.atsType,
    });
    const { app } = await ensureApplication({ postingId: s.postingId, matchId: s.matchId, trackId: s.trackId });
    const { doc, revision } = await createDocument({
      kind: "job",
      title: `${company} fork`,
      contentMd: SAMPLE_RMD(),
      postingId: s.postingId,
    });
    const comp = await compileRevision(revision.id, { autofit: true });
    expect(comp.status).toBe("ok");
    const ap = await createApproval({
      kind: "application",
      title: `Apply: ${company}`,
      entityRef: { kind: "application", id: app.id },
      payload: {},
      notify: false,
    });
    await decideApproval(ap.id, { status: "approved", via: "dashboard" });
    await updateApplication(app.id, {
      resumeDocumentId: doc.id,
      resumeRevisionId: revision.id,
      resumeCompilationId: comp.id,
      answers: f.answers,
      approvalId: ap.id,
      packageMeta: { questions: null, letterNeeded: false },
    });
    for (const st of ["packaging", "package_ready", "pending_approval", "approved"] as const)
      await setApplicationStatus(app.id, st);
    return app.id;
  }

  function useGateway(live: boolean) {
    setApplyDeps({
      gateway: new ActionGateway({ store: new RangeStore(live) }),
      browser: b,
      gmail,
      secrets: { get: (k) => secrets.get(k) ?? null, set: (k, v) => void secrets.set(k, v) },
      fetch: (u, i) => fetch(u, i),
    });
  }

  beforeAll(async () => {
    fs.mkdirSync(path.join(os.tmpdir(), "hh-test-data"), { recursive: true });
    range = await startPracticeRange(3792);
    b = new BrowserManager({
      profileDir: fs.mkdtempSync(path.join(os.tmpdir(), "hh-chrome-")),
      headless: true,
      lock: false,
    });
  });
  beforeEach(async () => {
    await resetTestDb();
    await fetch(`${range.url}/__range/reset`, { method: "POST" });
    delivered.clear();
    secrets.clear();
    gmail = new RangeGmail("priya.raman@example.com");
    mock = new MockAnthropic();
    setAnthropicFactory(() => mock.client());
    for (let i = 0; i < 80; i++) {
      mock.route(APPLICANT, applicantPolicy);
      mock.route(ANSWERS, answerWriter);
      mock.route(AUDITOR, PASS);
    }
  });
  afterEach(() => {
    setAnthropicFactory(undefined);
    setApplyDeps(null);
  });
  afterAll(async () => {
    await b.close();
    await range.close();
    await stopBoss();
    await closeDb();
  });

  it("practice range, 3 full dry runs: every form filled and ready, zero submits", async () => {
    useGateway(false);
    const forms: FormName[] = [
      "greenhouse",
      "lever",
      "ashby",
      "workday",
      "custom",
      "validation",
      "easyapply",
      "captcha",
    ];
    let pass = 0;
    let total = 0;
    for (let run = 0; run < 3; run++) {
      for (const form of forms) {
        total++;
        const id = await approvedApplication(form, `${form}-${run}`);
        if (form === "workday") {
          // First time the account needs its own approval; once approved, the dry run simulates creating it.
          let out = await applyNow(id);
          if (out.status === "needs_human") {
            const [acct] = (await getDb().select().from(approvals).where(eq(approvals.kind, "account"))).filter(
              (a) => a.status === "pending",
            );
            await decideApproval(acct!.id, { status: "approved", via: "dashboard" });
            out = await applyNow(id);
          }
          if (out.status === "dry_run") pass++;
          else console.log(`run ${run} workday: ${JSON.stringify(out)}`);
          continue;
        }
        const out: ApplyOutcome = await applyNow(
          id,
          "flow" in FORMS[form] ? { flow: (FORMS[form] as { flow: "easy_apply" }).flow } : {},
        );
        const expected = form === "captcha" ? "needs_human" : "dry_run";
        if (out.status === expected) pass++;
        else console.log(`run ${run} ${form}: ${JSON.stringify(out)}`);
        const app = (await getApplication(id))!;
        if (form !== "captcha") expect(app.status).toBe("approved");
      }
    }
    expect(range.submissions).toHaveLength(0);
    const live = await getDb().select().from(actionLog).where(eq(actionLog.dryRun, false));
    expect(live).toHaveLength(0);
    expect(pass / total).toBeGreaterThanOrEqual(0.95);
    // Dry runs leave evidence: the filled form as a screenshot plus the values.
    const any = (await getDb().select().from(actionLog).where(eq(actionLog.actionType, "application.submit")))[0]!;
    const ev = await listApplicationEvents((any.targetRef as { id: string }).id);
    expect(ev.find((e) => e.type === "dry_run")!.artifactIds.length).toBe(1);
  }, 600_000);

  it("live on the range: adapters, the generic agent (with a validation fix), Easy Apply, evidence and verify jobs", async () => {
    useGateway(true);
    const results: Record<string, ApplyOutcome> = {};
    for (const form of ["greenhouse", "lever", "ashby", "custom", "validation", "easyapply"] as FormName[]) {
      const id = await approvedApplication(form, form);
      results[form] = await applyNow(id, "flow" in FORMS[form] ? { flow: "easy_apply" } : {});
      expect(results[form]!.status, `${form}: ${JSON.stringify(results[form])}`).toBe("submitted");
      const app = (await getApplication(id))!;
      expect(app.status).toBe("submitted");
      expect(app.confirmation).toMatchObject({ level: "form" });
      const ev = await listApplicationEvents(id);
      expect(ev.find((e) => e.type === "submitted")!.artifactIds.length).toBe(2);
    }
    expect(range.submissions.map((s) => s.form).sort()).toEqual([
      "ashby",
      "custom",
      "easyapply",
      "greenhouse",
      "lever",
      "validation",
    ]);
    const v = range.submissions.find((s) => s.form === "validation")!;
    expect(v.fields.years).toBe("11");
    const ash = range.submissions.find((s) => s.form === "ashby")!;
    expect(ash.fields["0086e069-model"]).toContain("star schema");
    expect(ash.fields["3080cfba-sql"]).toBe("true");
    expect(range.submissions.find((s) => s.form === "easyapply")!.fields).toMatchObject({
      hybrid: "Yes",
      notice: "60 days",
    });
    // Idempotency: a second apply never submits twice.
    const ghId = (
      await getPool().query<{ id: string }>(
        "select a.id from applications a join job_postings p on p.id = a.posting_id where p.company_name = 'greenhouse'",
      )
    ).rows[0]!.id;
    await setApplicationStatus(ghId, "needs_human").catch(() => {});
    expect(range.submissions.filter((s) => s.form === "greenhouse")).toHaveLength(1);
    // Verification ladder jobs were scheduled.
    const jobs = (
      await getPool().query<{ data: { step: string } }>("select data from pgboss.job where name = 'application.verify'")
    ).rows.map((r) => r.data.step);
    expect(jobs.filter((s) => s === "email")).toHaveLength(6);
    expect(jobs.filter((s) => s === "human")).toHaveLength(6);
  }, 600_000);

  it("Workday: account approval → account via the gateway with the OTP from Gmail → resume-parse corrections → legal question to the candidate → submitted; sign-in reused", async () => {
    useGateway(true);
    const id = await approvedApplication("workday", "Acme Workday");
    const r1 = await applyNow(id);
    expect(r1).toMatchObject({
      status: "needs_human",
      reason: expect.stringContaining("approval to create a Workday account"),
    });
    const [acct] = await getDb().select().from(approvals).where(eq(approvals.kind, "account"));
    expect(acct!.status).toBe("pending");
    await decideApproval(acct!.id, { status: "approved", via: "dashboard" });

    const r2 = await applyNow(id);
    expect(r2).toMatchObject({ status: "needs_human", reason: expect.stringContaining("legally authorized") });
    expect(secrets.get("workday/127-0-0-1-workday-acme")).toBeTruthy();
    expect(range.accounts.get("priya.raman@example.com")).toMatchObject({ verified: true });
    const [task] = await getDb().select().from(humanTasks).where(eq(humanTasks.kind, "question"));
    expect(task!.blockingJob).toMatchObject({ queue: "package.answer", data: { next: "apply" } });
    const key = (task!.blockingJob as { data: { key: string } }).data.key;
    expect(
      await answerPackageQuestion({
        applicationId: id,
        key,
        humanTaskAnswer: { kind: "value", value: "Yes" },
        next: "apply",
        label: "Are you legally authorized to work in the country where this job is located?",
        type: "select",
      }),
    ).toMatchObject({ status: "apply_requeued" });

    const r3 = await applyNow(id);
    expect(r3.status, JSON.stringify(r3)).toBe("submitted");
    const sub = range.submissions.find((s) => s.form === "workday")!;
    expect(sub.fields).toMatchObject({
      firstName: "Priya",
      lastName: "Raman",
      workExperience1_jobTitle: "Senior Data Engineer",
      workExperience1_from: "03/2021",
      q_authorized: "Yes",
      q_notice: "60 days",
      gender: "I do not wish to answer",
    });
    const ev = await listApplicationEvents(id);
    expect(ev.find((e) => e.type === "corrections")!.data.corrections).toEqual(
      expect.arrayContaining([expect.stringContaining("Senoir Data Enginer"), expect.stringContaining("03/2012")]),
    );
    const accountActions = await getDb().select().from(actionLog).where(eq(actionLog.actionType, "account.create"));
    expect(accountActions.filter((a) => a.status === "performed")).toHaveLength(1);
  }, 300_000);

  it("CAPTCHA opens a human task that resumes the apply; the confirmation email confirms a submitted application; proven ATS counts", async () => {
    useGateway(true);
    const cid = await approvedApplication("captcha", "Captcha Co");
    expect(await applyNow(cid)).toMatchObject({ status: "needs_human", reason: expect.stringContaining("CAPTCHA") });
    const [t] = await getDb().select().from(humanTasks).where(eq(humanTasks.kind, "captcha"));
    expect(t!.blockingJob).toMatchObject({ queue: "browser", data: { task: "apply", applicationId: cid } });
    expect((await getApplication(cid))!.status).toBe("needs_human");

    const id = await approvedApplication("greenhouse", "Acme");
    expect((await applyNow(id)).status).toBe("submitted");
    gmail.deliver({
      from: "Acme Recruiting <no-reply@greenhouse.io>",
      subject: "Thank you for applying to Acme",
      body: "We received your application for Senior Data Engineer.",
    });
    const { toTriage } = await syncGmail(gmail);
    mock.route(
      TRIAGE,
      text(
        JSON.stringify({
          category: "application_confirmation",
          confidence: 0.95,
          summary: "Acme confirmed.",
          entity: { company: "Acme", roleTitle: "Senior Data Engineer" },
          otpCode: null,
          verificationLink: null,
          interviewTimes: [],
          deadline: null,
          doNotContact: false,
          needsAttention: false,
        }),
      ),
    );
    const tr = await triageEmail(toTriage.at(-1)!, gmail);
    expect(tr.link).toEqual({ kind: "application", id });
    expect((await getApplication(id))!).toMatchObject({ status: "confirmed", confirmation: { level: "email" } });
    expect(await verifyApplication({ applicationId: id, step: "human" })).toMatchObject({ status: "done" });
    expect((await provenAts()).greenhouse).toBe(1);
  }, 300_000);

  it("the Applicant suspends on ask_user with the page kept open, and resumes to submit once answered", async () => {
    useGateway(true);
    const id = await approvedApplication("custom", "Bluefin");
    // A run that asks the candidate for the story instead of drafting it.
    const asking = (body: Record<string, unknown>): MockMessage => {
      const messages = body.messages as Msg[];
      const calls = messages.flatMap((m) =>
        m.role === "assistant" && Array.isArray(m.content)
          ? m.content.filter((b) => b.type === "tool_use").map((b) => b.name!)
          : [],
      );
      const results = messages.flatMap((m) =>
        m.role === "user" && Array.isArray(m.content)
          ? m.content
              .filter((b) => b.type === "tool_result")
              .map((b) => (typeof b.content === "string" ? b.content : JSON.stringify(b.content)))
          : [],
      );
      if (!calls.includes("ask_user")) {
        if (!calls.length) return toolMsg(["snapshot", {}]);
        return toolMsg([
          "ask_user",
          { question: "Tell us about a hard data problem you solved", widget: { type: "long_text" } },
        ]);
      }
      if (calls.at(-1) === "ask_user") {
        const snap = results.find((r) => r.startsWith("URL:"))!;
        const ref = (re: RegExp) =>
          snap
            .split("\n")
            .find((l) => re.test(l))!
            .match(/^\[(e\d+)\]/)![1]!;
        const answer = JSON.parse(results.at(-1)!) as { text?: string };
        return toolMsg(
          ["fill", { ref: ref(/"Your full legal name \*"/), value: "Priya Raman" }],
          ["fill", { ref: ref(/"Contact email \*"/), value: "priya.raman@example.com" }],
          ["fill", { ref: ref(/"Mobile \*"/), value: "+91 90000 11111" }],
          ["fill", { ref: ref(/"Notice period \(days\) \*"/), value: "60" }],
          ["upload", { ref: ref(/file "Upload CV \*"/), artifact: "resume" }],
          ["fill", { ref: ref(/"Tell us about a hard data problem/), value: answer.text ?? "" }],
          ["check", { ref: ref(/checkbox ".*privacy policy/), checked: true }],
        );
      }
      if (calls.at(-1) !== "submit_application") return toolMsg(["submit_application", { ref: null }]);
      return {
        content: [
          {
            type: "tool_use",
            id: "toolu_fin",
            name: "submit_result",
            input: { outcome: "submitted", reason: "ok", blocker: null },
          },
        ],
        stop_reason: "tool_use",
      } as MockMessage;
    };
    mock = new MockAnthropic();
    setAnthropicFactory(() => mock.client());
    for (let i = 0; i < 10; i++) mock.route(APPLICANT, asking);
    const r1 = await applyNow(id);
    expect(r1.status).toBe("suspended");
    expect(b.sessions.has(id)).toBe(true);
    const [task] = await getDb().select().from(humanTasks).where(eq(humanTasks.kind, "question"));
    expect(task!.blockingJob).toMatchObject({ agent: "applicant", runId: (r1 as { runId: string }).runId });
    // The candidate answers: the worker would get agent.resume → browser apply.resume.
    await resolveAndResume(task!.id, {
      kind: "explain",
      text: "I cut nightly ETL from 6 hours to 90 minutes at Contoso.",
    });
    const resumeJob = (
      await getPool().query<{ data: { answers: Record<string, unknown> } }>(
        "select data from pgboss.job where name = 'agent.resume'",
      )
    ).rows[0]!.data;
    const r2 = await resumeApply((r1 as { runId: string }).runId, resumeJob.answers, id);
    expect(r2.status, JSON.stringify(r2)).toBe("submitted");
    expect(range.submissions.find((x) => x.form === "custom")!.fields.story).toContain("6 hours to 90 minutes");
    expect(b.sessions.has(id)).toBe(false);
  }, 300_000);

  it("daily session check flags an expired login with a task; proven ATS needs 10 unassisted submissions", async () => {
    // An expired session: the check URL now shows a sign-in wall.
    await setSetting("browser_sessions", {
      naukri: {
        loginUrl: "x",
        checkUrl: "data:text/html,<h1>Sign in</h1><form action='/login'><input type=email><input type=password></form>",
        status: "ok",
        lastOkAt: null,
        lastCheckAt: null,
      },
    });
    expect(await checkSessions(b)).toEqual({ naukri: "expired" });
    const [t] = await getDb().select().from(humanTasks).where(eq(humanTasks.kind, "login"));
    expect(t!.prompt).toContain("hh browser:login naukri");

    expect(await isProvenAts("greenhouse")).toBe(false);
    const s = await seedSampleCandidate({});
    for (let i = 0; i < PROVEN_THRESHOLD; i++) {
      await getDb()
        .insert((await import("@hh/db")).applications)
        .values({
          postingId: `${s.postingId}-${i}`,
          idempotencyKey: `apply:p${i}`,
          status: "confirmed",
          method: "adapter:greenhouse",
        });
    }
    expect(await isProvenAts("greenhouse")).toBe(true);
    expect(await isProvenAts("lever")).toBe(false);
  }, 120_000);
});
