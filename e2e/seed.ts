/**
 * e2e seed scenarios, run with tsx against the *test* database (DATABASE_URL must end in _test).
 * Usage: tsx e2e/seed.ts <scenario> [args]; prints one JSON line.
 */

import fs from "node:fs";
import { applyApproval, applyScore } from "@hh/agents";
import {
  approvals,
  closeDb,
  companies,
  conversations,
  createApproval,
  createFact,
  filterResults,
  getDb,
  jobPostings,
  matches,
  notify,
  openHumanTask,
  setPaused,
  sources,
  stopBoss,
  tracks,
} from "@hh/db";
import { resetTestDb } from "@hh/db/testing";
import { createDocument, forkDocument } from "@hh/resume";

const scenarios: Record<string, (...args: string[]) => Promise<Record<string, unknown>>> = {
  async reset() {
    await resetTestDb();
    return { ok: true };
  },

  /** A profile questionnaire whose questions are prepared (ADR 007): a conflict, a logistics number, a preference. */
  async questionnaire() {
    const w = (type: string, extra: Record<string, unknown> = {}) => ({
      type,
      options: null,
      unit: null,
      currency: null,
      placeholder: null,
      ...extra,
    });
    const q = (
      id: string,
      kind: string,
      question: string,
      widget: unknown,
      target: unknown,
      sources: unknown = null,
    ) => ({
      id,
      kind,
      question,
      why: kind === "conflict" ? "Your resume and LinkedIn differ" : null,
      sources,
      widget,
      target,
      status: "open",
      answer: null,
      answeredAt: null,
      followUp: "none",
      parentId: null,
    });
    const now = new Date().toISOString();
    const [conv] = await getDb()
      .insert(conversations)
      .values({
        kind: "questionnaire",
        title: "Profile questionnaire",
        status: "active",
        state: {
          phase: "asking",
          linkedin: { status: "done", reason: null, importId: null, profileUrl: "https://www.linkedin.com/in/priya/" },
          resume: { status: "done", importId: null, filename: "priya.pdf", error: null },
          analysis: { status: "done", error: null, runId: null, startedAt: now },
          merged: {
            basics: { name: "Priya Raman", headline: "Senior Data Engineer", location: "Bengaluru" },
            experiences: [
              { title: "Senior Data Engineer", org: "Northwind Payments", start: "2021-03", end: null, src: "both" },
              { title: "Data Engineer", org: "Contoso Retail", start: "2017-07", end: "2021-02", src: "both" },
            ],
            education: [],
            certifications: [],
            skills: [{ name: "Spark", src: "both" }],
          },
          held: ["experiences:0"],
          decisions: {},
          questions: [
            q(
              "start",
              "conflict",
              "When did you start at Northwind Payments?",
              w("single_select", {
                options: [
                  { value: "2021-03", label: "Mar 2021 (resume)" },
                  { value: "2021-01", label: "Jan 2021 (LinkedIn)" },
                ],
              }),
              { type: "field", section: "experiences", index: 0, field: "start" },
              { resume: "Mar 2021", linkedin: "Jan 2021" },
            ),
            q("notice", "logistics", "What's your notice period?", w("number", { unit: "days" }), {
              type: "logistics",
              key: "notice_period_days",
            }),
            q(
              "roles",
              "preference",
              "Which roles should we target?",
              w("multi_select", {
                options: [
                  { value: "Analytics Engineer", label: "Analytics Engineer" },
                  { value: "Data Platform Lead", label: "Data Platform Lead" },
                  { value: "ML Engineer", label: "ML Engineer" },
                ],
              }),
              { type: "preference", key: "target_roles" },
            ),
          ],
          notes: [],
          startedAt: now,
          finishedAt: null,
        },
      })
      .returning();
    return { conversationId: conv!.id };
  },

  /** A master resume (fixture) and a track fork. */
  async studio() {
    const contentMd = fs.readFileSync("packages/resume/fixtures/sample.rmd", "utf8");
    const { doc } = await createDocument({ kind: "master", title: "Master resume", contentMd });
    const { doc: track } = await forkDocument(doc.id, { kind: "track", title: "Analytics Engineering" });
    return { masterId: doc.id, trackId: track.id };
  },

  /** A master resume plus one proposed track with its approval (Tracks page). */
  async tracks() {
    const contentMd = fs.readFileSync("packages/resume/fixtures/sample.rmd", "utf8");
    await createDocument({ kind: "master", title: "Master resume", contentMd });
    const exp = await createFact({
      kind: "experience",
      body: { title: "Senior Data Engineer", org: "Northwind", start: "2021-03" },
      source: "resume",
      verified: true,
    });
    const hypothesis = {
      title: "Analytics Engineer",
      family: "Data",
      seniority: "IC4",
      pivotDistance: "adjacent",
      whyFit: `Built the metrics layer used by 300+ analysts [${exp.ref}].`,
      transferableEvidence: [exp.ref],
      gaps: [{ skill: "LookML", severity: "minor", mitigation: "Ship a LookML side project" }],
      marketSignal: {
        postings30d: 12,
        regions: [{ region: "Europe", count: 8 }],
        sampleTitles: ["Analytics Engineer"],
      },
      search: { titles: ["Analytics Engineer"], keywords: ["dbt"], exclude: ["intern"], seniorityTerms: ["senior"] },
      compBand: { currency: "EUR", min: 60000, max: 85000, basis: "remote EU" },
      resumeAngle: "Lead with the metrics layer.",
    };
    const [t] = await getDb()
      .insert(tracks)
      .values({
        title: hypothesis.title,
        family: "Data",
        seniority: "IC4",
        status: "proposed",
        hypothesis,
        search: hypothesis.search,
      })
      .returning();
    const a = await createApproval({
      kind: "track",
      title: "New track: Analytics Engineer",
      entityRef: { kind: "track", id: t!.id },
      payload: { action: "create", trackId: t!.id, hypothesis },
    });
    await getDb().update(tracks).set({ approvalId: a.id });
    return { trackId: t!.id, approvalId: a.id, ref: exp.ref };
  },

  /** Runs the worker's approval.apply step for every decided approval (the e2e has no worker). */
  async "apply-approvals"() {
    const rows = await getDb().select().from(approvals);
    const out = [];
    for (const r of rows) if (r.status !== "pending") out.push(await applyApproval(r.id));
    return { applied: out.length };
  },

  /** An active track, a source, three postings and scored matches (Pipeline, Job detail, Companies). */
  async pipeline() {
    const [t] = await getDb()
      .insert(tracks)
      .values({
        title: "Analytics Engineer",
        family: "Data",
        seniority: "IC4",
        status: "active",
        hypothesis: {},
        search: { titles: ["Analytics Engineer"], keywords: ["dbt"], exclude: [], seniorityTerms: [] },
      })
      .returning();
    const [c] = await getDb()
      .insert(companies)
      .values({
        name: "Northwind",
        nameNorm: "northwind",
        domain: "northwind.example",
        atsType: "greenhouse",
        atsSlug: "northwind",
        watch: true,
        priority: 4,
      })
      .returning();
    await getDb()
      .insert(sources)
      .values({
        type: "greenhouse",
        key: "northwind",
        config: { companyName: "Northwind" },
        health: {
          status: "ok",
          consecutiveFailures: 0,
          lastError: null,
          lastSuccessAt: new Date().toISOString(),
          lastCount: 3,
        },
      });
    const mk = async (title: string, loc: string, workplace: string, fp: string) => {
      const [p] = await getDb()
        .insert(jobPostings)
        .values({
          companyId: c!.id,
          companyName: "Northwind",
          title,
          titleNorm: title.toLowerCase(),
          locations: [
            { raw: loc, city: loc.startsWith("Bengaluru") ? "Bengaluru" : null, country: "IN", region: "India" },
          ],
          workplace,
          fingerprint: fp,
          status: "eligible",
          descriptionMd: "We use dbt and Snowflake.",
          applyUrl: "https://example.com/apply",
        })
        .returning();
      await getDb()
        .insert(filterResults)
        .values({ postingId: p!.id, trackId: "", passed: true, reasons: [], eligibility: "eligible", details: {} });
      const [m] = await getDb().insert(matches).values({ postingId: p!.id, trackId: t!.id }).returning();
      return { p: p!, m: m! };
    };
    const a = await mk("Senior Analytics Engineer", "Bengaluru, India", "hybrid", "fp-a");
    const b = await mk("Analytics Engineer II", "Remote (APAC)", "remote", "fp-b");
    const c3 = await mk("Junior Data Analyst", "Bengaluru", "onsite", "fp-c");
    const sc = (ta: number, sk: number) => ({
      eligibility: "eligible" as const,
      eligibilityReason: "Bengaluru hybrid",
      score: 0,
      subscores: {
        trackAlignment: ta,
        skillsCoverage: sk,
        seniorityFit: 12,
        domainRelevance: 8,
        locationFit: 10,
        compFit: 3,
        companySignal: 7,
      },
      mustHaveGaps: ["LookML"],
      strengths: ["dbt migration"],
      redFlags: [],
      pivotAngle: "Lead with the dbt migration",
      keywords: ["dbt"],
      confidence: 0.8,
    });
    await applyScore(a.m.id, sc(24, 22), null);
    await applyScore(b.m.id, sc(18, 12), null);
    await applyScore(c3.m.id, sc(5, 5), null);
    return { trackId: t!.id, postingA: a.p.id, matchA: a.m.id, matchB: b.m.id };
  },

  /** A few unverified resume facts for the confirm-facts UI. */
  async facts() {
    const exp = await createFact({
      kind: "experience",
      body: { title: "Data Engineer", org: "Contoso", start: "2019-01" },
      source: "resume",
      verified: false,
    });
    const ach = await createFact({
      kind: "achievement",
      body: { text: "Reduced ETL runtime by 75%", experienceRef: exp.ref },
      source: "resume",
      verified: false,
      provenance: { quote: "Reduced nightly ETL runtime from 6 hours to 90 minutes" },
    });
    await createFact({ kind: "skill", body: { name: "Spark", category: "Data" }, source: "resume", verified: false });
    return { expRef: exp.ref, achId: ach.id };
  },
};

Object.assign(scenarios, {
  /** Inbox: two tier-A applications, one tier-B, an outreach draft, a select question and an alert. */
  async inbox() {
    const app = (company: string, tier: string, score: number) =>
      createApproval({
        kind: "application",
        title: `Apply: ${company} · Data Engineer`,
        entityRef: { kind: "posting", id: `p-${company}` },
        payload: {
          company,
          title: "Data Engineer",
          score,
          why: `Strong match at ${company}`,
          answers: [{ q: "Notice period", a: "30 days" }],
        },
        tier,
      });
    const a1 = await app("Acme", "A", 88);
    const a2 = await app("Globex", "A", 81);
    const b1 = await app("Initech", "B", 66);
    const o = await createApproval({
      kind: "outreach",
      title: "Email Priya (Acme)",
      entityRef: { kind: "contact", id: "c-priya" },
      payload: {
        channel: "email",
        contactName: "Priya",
        contactTitle: "Engineering Manager",
        step: 1,
        subject: "Data Engineer role",
        body: "Hi Priya, I applied for the Data Engineer role.",
      },
    });
    const t = await openHumanTask({
      kind: "question",
      prompt: "Are you willing to relocate to Bengaluru?",
      widget: {
        type: "single_select",
        options: [
          { value: "yes", label: "Yes" },
          { value: "no", label: "No" },
        ],
      },
    });
    await notify({ kind: "reply", title: "Interview invite: Acme", body: "Tue 4pm IST", priority: "high" });
    return { a1: a1.id, a2: a2.id, b1: b1.id, outreach: o.id, task: t.id };
  },

  async state() {
    const pool = (await import("@hh/db")).getPool();
    const ap = (await pool.query("select id, status, reason_chip, edits from approvals order by created_at")).rows;
    const ht = (await pool.query("select id, status, answer from human_tasks")).rows;
    const jobs = (await pool.query("select name, count(*)::int as n from pgboss.job group by 1")).rows;
    const paused = (await pool.query("select value from settings where key = 'global_pause'")).rows[0]?.value ?? false;
    return { approvals: ap, tasks: ht, jobs, paused };
  },

  /**
   * A new vertical (ADR 010) planned by a scripted model: an existing "Forward Deployed Engineer" track it overlaps, a
   * weak fit, and one clarifying question. The worker's later steps are the `vertical-draft` and `vertical-finish`
   * scenarios (there's no worker in the e2e).
   */
  async vertical() {
    const { setAnthropicFactory } = await import("@hh/llm");
    const { MockAnthropic, submit } = await import("@hh/llm/testing/mock-anthropic");
    const { planVertical } = await import("@hh/agents");
    const { startVertical } = await import("@hh/db");
    const exp = await createFact({
      kind: "experience",
      body: { title: "Senior Data Engineer", org: "Northwind", start: "2021-03" },
      source: "resume",
      verified: true,
    });
    const ach = await createFact({
      kind: "achievement",
      body: { text: "Ran the partner integrations programme", experienceRef: exp.ref },
      source: "resume",
      verified: true,
    });
    const [fde] = await getDb()
      .insert(tracks)
      .values({
        title: "Forward Deployed Engineer",
        family: "Engineering",
        seniority: "IC4",
        status: "active",
        hypothesis: {},
        search: { titles: ["Forward Deployed Engineer"], keywords: [], exclude: [], seniorityTerms: [] },
      })
      .returning();
    const mock = new MockAnthropic();
    setAnthropicFactory(() => mock.client());
    const w = { options: null, unit: null, currency: null, placeholder: null };
    mock.route(
      "# A15 Vertical Planner",
      submit({
        understood: "Solutions Engineer at developer-tools companies, remote from Europe",
        overlap: { trackId: fde!.id, reason: "Both are customer-facing engineering roles" },
        fit: {
          level: "weak",
          summary: `Integrations work transfers [${ach.ref}], but you haven't carried a quota.`,
          gaps: [{ skill: "Quota", severity: "major", mitigation: "Frame partner revenue" }],
        },
        market: "Steady demand for remote solutions engineers in Europe.",
        questions: [
          {
            id: "stage",
            question: "What kind of company would you like?",
            why: null,
            widget: { ...w, type: "short_text" },
          },
        ],
        notes: [],
      }),
    );
    const v = await startVertical("Solutions engineer at developer-tools startups");
    await planVertical(v.id);
    return { id: v.id, ref: ach.ref };
  },

  /** The worker's draft for the seeded vertical: a new track to review. */
  async "vertical-draft"(id: string) {
    const { setAnthropicFactory } = await import("@hh/llm");
    const { MockAnthropic, submit } = await import("@hh/llm/testing/mock-anthropic");
    const { draftVertical } = await import("@hh/agents");
    const { getVertical } = await import("@hh/db");
    const ref = (await getVertical(id))!.state.findings!.fit.summary.match(/f_[a-z0-9]+/)![0];
    const mock = new MockAnthropic();
    setAnthropicFactory(() => mock.client());
    mock.route(
      "# A15 Vertical Planner",
      submit({
        followUps: [],
        track: {
          title: "Solutions Engineer – Developer Tools",
          family: "Solutions",
          seniority: "IC4",
          pivotDistance: "stretch",
          whyFit: `Ran the partner integrations programme [${ref}].`,
          transferableEvidence: [ref],
          gaps: [{ skill: "Quota", severity: "major", mitigation: "Frame partner revenue" }],
          marketSignal: { postings30d: 0, regions: [], sampleTitles: [] },
          search: {
            titles: ["Solutions Engineer", "Sales Engineer"],
            keywords: [],
            exclude: ["intern"],
            seniorityTerms: [],
          },
          compBand: { currency: "EUR", min: 60000, max: 85000, basis: "remote EU, 2026" },
          resumeAngle: "Lead with the integrations work.",
        },
        widen: null,
        summary: "Pre-sales solutions engineering at devtools startups.",
      }),
    );
    return draftVertical(id);
  },

  /** The worker's activation of the confirmed vertical. */
  async "vertical-finish"(id: string) {
    const { finishVertical } = await import("@hh/agents");
    return finishVertical(id);
  },

  /** A real package built through the pipeline with a scripted model (no API key), plus a tier-B match without one. */
  async package() {
    const { setAnthropicFactory } = await import("@hh/llm");
    const { MockAnthropic, submit, text, toolUse } = await import("@hh/llm/testing/mock-anthropic");
    const { buildPackage } = await import("@hh/agents");
    const { seedSampleCandidate } = await import("../packages/agents/src/testing/candidate");
    const mock = new MockAnthropic();
    setAnthropicFactory(() => mock.client());
    mock.route(
      "# A6 Researcher",
      submit({
        company: {
          name: "Acme",
          oneLiner: "Acme builds payments analytics.",
          products: [],
          stage: null,
          size: null,
          hq: null,
        },
        recentNews: [],
        techAndTeam: [],
        roleAngle: "Own the semantic layer.",
        talkingPoints: ["The Insights relaunch"],
        cultureSignals: [],
        risks: [],
        remoteForIndia: "EOR in India",
        sources: [],
      }),
    );
    mock.route(
      "# A7 Tailor",
      toolUse("read_resume", {}),
      toolUse("apply_resume_patch", {
        ops: [
          {
            op: "rewrite_bullet",
            id: "b-nw-2",
            text: "Led a 4-person team that shipped the self-serve metrics layer used by 300+ analysts.",
            factRefs: ["f_aaa002"],
          },
        ],
        message: "tailor",
      }),
      toolUse("compile_and_fit", {}),
      submit({
        changes: "Led with the metrics layer.",
        letter: null,
        coveredKeywords: ["dbt"],
        missingKeywords: ["Kubernetes"],
        notes: "",
      }),
    );
    mock.route(
      "# A8 Truth Auditor",
      text(JSON.stringify({ claims: [], verdict: "pass", summary: "All claims are supported." })),
    );
    const a = await seedSampleCandidate({});
    const out = await buildPackage({ matchId: a.matchId }, { fetch: async () => new Response("", { status: 404 }) });
    const b = await seedSampleCandidate({ company: "Globex", title: "Analytics Engineer", tier: "B" });
    return {
      postingId: a.postingId,
      applicationId: out.applicationId ?? "",
      status: out.status,
      tierBPosting: b.postingId,
      tierBMatch: b.matchId,
    };
  },

  /**
   * A real application submitted live to the practice range (local mock ATS) through the gateway, with evidence.
   * Uses headless Chrome and a range-only policy; nothing leaves this machine.
   */
  async applied() {
    const { ActionGateway } = await import("@hh/core");
    const { BrowserManager } = await import("@hh/browser");
    const { applyNow, setApplyDeps } = await import("@hh/agents");
    const db = await import("@hh/db");
    const { compileRevision } = await import("@hh/resume");
    const { SAMPLE_RMD, seedSampleCandidate } = await import("../packages/agents/src/testing/candidate");
    class RangeStore extends db.PgGatewayStore {
      override async loadPolicy() {
        const p = await super.loadPolicy();
        const windows = Object.fromEntries(
          Object.keys(p.windows).map((k) => [k, { startHour: 0, endHour: 24 }]),
        ) as typeof p.windows;
        return {
          ...p,
          dryRunEnv: false,
          dryRunChannels: { ...p.dryRunChannels, apply: false },
          caps: { ...p.caps, apply: { daily: 99, weekly: 99, perCompany30d: 99, minGapMinutes: 0 } },
          windows,
        };
      }
    }
    const s = await seedSampleCandidate({
      company: "Acme",
      title: "Senior Analytics Engineer",
      applyUrl: "http://127.0.0.1:3739/greenhouse/acme/jobs/1001",
      atsType: "greenhouse",
    });
    const { app } = await db.ensureApplication({ postingId: s.postingId, matchId: s.matchId, trackId: s.trackId });
    const { doc, revision } = await createDocument({
      kind: "job",
      title: "Acme fork",
      contentMd: SAMPLE_RMD(),
      postingId: s.postingId,
    });
    const comp = await compileRevision(revision.id, { autofit: true });
    const ap = await createApproval({
      kind: "application",
      title: "Apply: Acme",
      entityRef: { kind: "application", id: app.id },
      payload: {},
      notify: false,
    });
    await db.decideApproval(ap.id, { status: "approved", via: "dashboard" });
    const a = (key: string, label: string, value: string, display: string | null = null, type = "text") => ({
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
    await db.updateApplication(app.id, {
      resumeDocumentId: doc.id,
      resumeCompilationId: comp.id,
      approvalId: ap.id,
      packageMeta: { questions: null, letterNeeded: false },
      answers: [
        a("first_name", "First Name", "Priya"),
        a("last_name", "Last Name", "Raman"),
        a("email", "Email", "priya.raman@example.com"),
        a("resume", "Resume/CV", "artifact", null, "file"),
        a("question_101", "Are you currently based in Bengaluru?", "1", "Yes", "select"),
        a("question_102", "Sponsorship", "0", "No", "select"),
        a("question_104", "What is your notice period?", "60 days"),
      ],
    });
    for (const st of ["packaging", "package_ready", "pending_approval", "approved"] as const)
      await db.setApplicationStatus(app.id, st);
    const b = new BrowserManager({ headless: true, lock: false, profileDir: fs.mkdtempSync("/tmp/hh-e2e-chrome-") });
    setApplyDeps({ gateway: new ActionGateway({ store: new RangeStore() }), browser: b });
    try {
      const out = await applyNow(app.id);
      return { postingId: s.postingId, applicationId: app.id, status: out.status };
    } finally {
      await b.close();
    }
  },

  /** Outreach CRM data (contacts, threads, messages) and a tripped LinkedIn breaker past its pause. */
  async outreach() {
    const db = await import("@hh/db");
    const [c1] = await db
      .getDb()
      .insert(db.contacts)
      .values({
        companyName: "Acme",
        fullName: "Priya Sharma",
        title: "Engineering Manager",
        roleType: "hiring_manager",
        email: "priya.sharma@acme.com",
        emailStatus: "verified",
        linkedinUrl: "https://www.linkedin.com/in/priya-sharma-example/",
        source: "linkedin_hiring_team",
        lastContactedAt: new Date(),
      })
      .returning();
    const [c2] = await db
      .getDb()
      .insert(db.contacts)
      .values({
        companyName: "Acme",
        fullName: "Rahul Menon",
        title: "Technical Recruiter",
        roleType: "recruiter",
        email: "rahul.menon@acme.com",
        emailStatus: "guessed",
        source: "linkedin_search",
        doNotContact: true,
      })
      .returning();
    const [t1] = await db
      .getDb()
      .insert(db.outreachThreads)
      .values({ contactId: c1!.id, channel: "email", status: "active", variant: "A" })
      .returning();
    const [t2] = await db
      .getDb()
      .insert(db.outreachThreads)
      .values({ contactId: c2!.id, channel: "linkedin", status: "replied", inviteStatus: "accepted", variant: "B" })
      .returning();
    await db
      .getDb()
      .insert(db.outreachMessages)
      .values([
        {
          threadId: t1!.id,
          step: 1,
          kind: "email_cold",
          subject: "Senior Data Engineer application",
          body: "Hi Priya, I applied for the role...",
          status: "sent",
          sentAt: new Date(),
          idempotencyKey: `email:${t1!.id}:1`,
        },
        {
          threadId: t1!.id,
          step: 2,
          kind: "email_followup",
          subject: "Re: Senior Data Engineer application",
          body: "A quick follow-up...",
          status: "pending_approval",
          idempotencyKey: `email:${t1!.id}:2`,
        },
        {
          threadId: t2!.id,
          step: 1,
          kind: "li_invite",
          body: "",
          status: "sent",
          sentAt: new Date(),
          idempotencyKey: `li-invite:${c2!.id}`,
        },
      ]);
    const b = await db.getSetting("breakers");
    await db.setSetting("breakers", {
      ...b,
      linkedin: {
        tripped: true,
        reason: "checkpoint (/checkpoint/challenge/)",
        trippedAt: new Date(Date.now() - 73 * 3600_000).toISOString(),
        until: new Date(Date.now() - 3600_000).toISOString(),
        acknowledged: false,
        consecutiveFailures: 0,
      },
    });
    return { ok: true };
  },

  /** Analytics: one track with 3 matches, 2 submitted applications (1 replied by email), costs, verdicts. */
  async analytics() {
    const db = await import("@hh/db");
    const g = db.getDb();
    const [t] = await g
      .insert(db.tracks)
      .values({
        title: "Analytics Engineer",
        family: "Data",
        seniority: "IC4",
        status: "active",
        hypothesis: {},
        search: { titles: ["Analytics Engineer"], keywords: [], exclude: [], seniorityTerms: [] },
      })
      .returning();
    const [src] = await g.insert(db.sources).values({ type: "greenhouse", key: "acme" }).returning();
    const ids: string[] = [];
    for (const [i, tier, status] of [
      [1, "A", "responded"],
      [2, "A", "submitted"],
      [3, "C", null],
    ] as const) {
      const [p] = await g
        .insert(db.jobPostings)
        .values({
          companyName: `Co${i}`,
          title: "Analytics Engineer",
          titleNorm: "analytics engineer",
          fingerprint: `an${i}`,
          eligibility: "eligible",
          status: "scored",
        })
        .returning();
      await g.insert(db.jobSightings).values({
        postingId: p!.id,
        sourceId: src!.id,
        sourceType: "greenhouse",
        externalId: `an${i}`,
        url: "https://x",
        raw: {},
      });
      const [m] = await g
        .insert(db.matches)
        .values({
          postingId: p!.id,
          trackId: t!.id,
          tier,
          score: 80,
          eligibility: "eligible",
          status: "scored",
          userVerdict: tier === "A" ? "approve" : "skip",
          verdictAt: new Date(),
        })
        .returning();
      if (!status) continue;
      const [a] = await g
        .insert(db.applications)
        .values({
          postingId: p!.id,
          matchId: m!.id,
          trackId: t!.id,
          status,
          idempotencyKey: `apply:${p!.id}`,
          submittedAt: new Date(Date.now() - 4 * 86400000),
          method: "adapter:greenhouse",
        })
        .returning();
      ids.push(a!.id);
      await g.insert(db.agentRuns).values({
        agent: "tailor",
        status: "succeeded",
        model: "m",
        effort: "high",
        costUsd: 0.9,
        entityRef: { kind: "application", id: a!.id },
      });
    }
    await g
      .insert(db.applicationEvents)
      .values({ applicationId: ids[0]!, type: "status:responded", at: new Date(Date.now() - 2 * 86400000) });
    return { trackId: t!.id };
  },

  async unpause() {
    await setPaused(false);
    return {};
  },
});

async function main() {
  const [name, ...args] = process.argv.slice(2);
  if (!process.env.DATABASE_URL?.endsWith("_test")) throw new Error("seed only runs against a *_test database");
  // Seeds script the model with MockAnthropic: pin the API provider whatever the caller's environment says.
  const { setLlmProviderOverride } = await import("@hh/llm");
  setLlmProviderOverride("api");
  const fn = scenarios[name ?? ""];
  if (!fn) throw new Error(`unknown scenario ${name}`);
  console.log(JSON.stringify(await fn(...args)));
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await stopBoss().catch(() => {});
    await closeDb();
  });
