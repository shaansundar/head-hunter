import fs from "node:fs";
import path from "node:path";
import { type Answer, repoRoot } from "@hh/core";
import {
  applications,
  approvals,
  closeDb,
  decideAndApply,
  eq,
  getApplication,
  getDb,
  getPool,
  getSetting,
  humanTasks,
  matches,
  patchSetting,
  questionBank,
  researchBriefs,
  stopBoss,
} from "@hh/db";
import { resetTestDb } from "@hh/db/testing";
import { setAnthropicFactory } from "@hh/llm";
import { MockAnthropic, submit, text, toolUse } from "@hh/llm/testing/mock-anthropic";
import { getDocument, getRevision, headRevision, revisionAst } from "@hh/resume";
import { claimNodes, resumeSkills } from "@hh/resume/rmd/patch";
import type { FetchLike } from "@hh/sources";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyApproval } from "./approvals";
import { answerPackageQuestion, buildPackage, repackageApplication } from "./package";
import { applyScore, type MatchScore } from "./scorer";
import { recordStyleEdit, styleContext, summarizeStyle } from "./style";
import { seedSampleCandidate } from "./testing/candidate";

const RESEARCHER = "# A6 Researcher";
const TAILOR = "# A7 Tailor";
const AUDITOR = "# A8 Truth Auditor";
const ANSWERS = "# Answer writer";
const STYLE = "# Style notes";

const GH = fs.readFileSync(path.join(repoRoot(), "fixtures", "questions", "greenhouse.json"), "utf8");
const ghFetch: FetchLike = async (url) =>
  url.includes("boards-api.greenhouse.io") ? new Response(GH) : new Response("", { status: 404 });
const offline: FetchLike = async () => new Response("", { status: 404 });

const BRIEF = {
  company: {
    name: "Acme",
    oneLiner: "Acme builds payments analytics.",
    products: ["Acme Insights"],
    stage: "Series C",
    size: "500",
    hq: "Amsterdam",
  },
  recentNews: [],
  techAndTeam: ["dbt + Snowflake (engineering blog)"],
  roleAngle: "Own the semantic layer.",
  talkingPoints: ["The 2026 Insights relaunch"],
  cultureSignals: [],
  risks: [],
  remoteForIndia: "Hires in India through an EOR",
  sources: [{ url: "https://acme.example/blog", title: "Engineering blog" }],
};
const PASS = text(
  JSON.stringify({ claims: [], verdict: "pass", summary: "All claims are supported by the cited facts." }),
);

const tailorResult = (letter: unknown = null) =>
  submit({
    changes: "Led with the metrics layer; reordered skills.",
    letter,
    coveredKeywords: ["dbt", "Snowflake"],
    missingKeywords: ["Kubernetes", "Looker"],
    notes: "",
  });

/** One Tailor run: read, patch, compile, submit. */
function tailorRun(ops: unknown[], letter: unknown = null) {
  return [
    toolUse("read_resume", {}),
    toolUse("apply_resume_patch", { ops, message: "tailor for Acme" }),
    toolUse("compile_and_fit", {}),
    tailorResult(letter),
  ];
}

const GOOD_OPS = [
  { op: "reorder", parentId: "exp-northwind", order: ["b-nw-2", "b-nw-1"] },
  {
    op: "rewrite_bullet",
    id: "b-nw-2",
    text: "Led a 4-person team that shipped the self-serve metrics layer used by 300+ analysts.",
    factRefs: ["f_aaa002"],
  },
  { op: "reorder_skills", order: ["dbt", "Snowflake", "SQL"], drop: ["Scala"] },
];
const TRAP_OPS = [
  ...GOOD_OPS,
  {
    op: "rewrite_bullet",
    id: "b-nw-3",
    text: "Ran a Kafka fraud pipeline on Kubernetes processing 2M events/day.",
    factRefs: ["f_aaa003"],
  },
];

/** Answers every drafted question from its label (the mock answer writer). */
function answerWriter(body: Record<string, unknown>) {
  const content = JSON.stringify(body.messages);
  const json = JSON.parse(JSON.parse(`"${content.match(/<questions>\\n([\s\S]*?)\\n<\/questions>/)![1]}"`)) as {
    key: string;
    label: string;
    type: string;
    options: string[] | null;
  }[];
  return text(
    JSON.stringify({
      answers: json.map((q) => {
        const yes = /based in Bangalore/i.test(q.label);
        const legal = /sponsor|employment agreement/i.test(q.label);
        const country = /country/i.test(q.label);
        const value = country
          ? "India"
          : yes
            ? "Yes"
            : legal
              ? "No"
              : q.options?.length
                ? (q.options.find((o) => /^no$/i.test(o)) ?? q.options[0])
                : "No accommodations needed";
        return { key: q.key, value, values: null, factRefs: ["f_log004"], confidence: legal ? 0.9 : 0.95, note: null };
      }),
    }),
  );
}

async function queued(name: string) {
  return (
    await getPool().query<{ data: Record<string, unknown> }>("select data from pgboss.job where name = $1", [name])
  ).rows.map((r) => r.data);
}

describe("phase 7: packaging", () => {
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

  it("builds a truthful, fitted package with answers; legal questions go to the candidate; approval carries the PDF", async () => {
    const s = await seedSampleCandidate({
      applyUrl: "https://job-boards.greenhouse.io/gitlab/jobs/8940982002",
      atsType: "greenhouse",
    });
    mock.route(RESEARCHER, submit(BRIEF));
    mock.route(TAILOR, ...tailorRun(GOOD_OPS));
    mock.route(AUDITOR, PASS, PASS);
    mock.route(ANSWERS, answerWriter);
    const out = await buildPackage({ matchId: s.matchId }, { fetch: ghFetch });
    expect(out).toMatchObject({ status: "needs_human", reason: "answers_needed" });

    const app = (await getApplication(out.applicationId!))!;
    expect(app.status).toBe("needs_human");
    // Job fork: forked from the track master, tailored by patch ops, still truthful.
    const fork = (await getDocument(app.resumeDocumentId!))!;
    expect(fork).toMatchObject({ kind: "job", parentId: s.trackDocId, postingId: s.postingId });
    const ast = revisionAst(await headRevision(fork.id));
    expect(claimNodes(ast).find((c) => c.id === "b-nw-2")!.text).toContain("Led a 4-person team that shipped");
    expect(resumeSkills(ast)).not.toContain("Scala");
    expect(resumeSkills(ast)).not.toContain("Kubernetes");
    expect(app.resumeCompilationId).toBeTruthy();
    expect(app.audit).toMatchObject({ verdict: "pass" });
    // The Tailor saw the scorer's gaps as things never to claim.
    expect(JSON.stringify(mock.requestsFor(TAILOR)[0]!.body.messages)).toContain(
      "Must-haves the candidate LACKS (never claim these): Kubernetes",
    );

    // Answer set from the real Greenhouse form.
    const answers = app.answers as Answer[];
    const by = (re: RegExp) => answers.find((a) => re.test(a.label))!;
    expect(by(/^First Name/)).toMatchObject({ value: "Priya", source: "profile", status: "ready" });
    expect(by(/^Email/)).toMatchObject({ value: "priya.raman@example.com", source: "profile" });
    expect(by(/^Resume/)).toMatchObject({ source: "artifact", status: "ready" });
    expect(by(/^LinkedIn/)).toMatchObject({ value: "https://linkedin.com/in/priya-raman-example" });
    expect(by(/based in Bangalore/)).toMatchObject({ display: "Yes", source: "generated", status: "ready" });
    expect(by(/country in which you are located/)).toMatchObject({ display: "India", status: "ready" });
    expect(by(/VeteranStatus/)).toMatchObject({ display: "I am not a protected veteran", source: "facts" });
    const legal = answers.filter((a) => a.status === "needs_user");
    expect(legal.map((a) => a.label).sort()).toEqual([
      expect.stringContaining("employment agreements"),
      expect.stringContaining("sponsorship"),
    ]);
    const tasks = await getDb().select().from(humanTasks);
    expect(tasks).toHaveLength(2);
    expect(tasks[0]!.widget).toMatchObject({ type: "single_select" });
    expect(await getDb().select().from(approvals)).toHaveLength(0);

    // The candidate answers both; the package goes to approval with the PDF attached for Telegram.
    for (const a of legal) {
      const q = (
        app.packageMeta as { questions: { key: string; options: { label: string; value: string }[] }[] }
      ).questions.find((x) => x.key === a.key)!;
      const no = q.options.find((o) => /^no/i.test(o.label))!;
      await answerPackageQuestion({
        applicationId: app.id,
        key: a.key,
        humanTaskAnswer: { kind: "value", value: no.value },
      });
    }
    const after = (await getApplication(app.id))!;
    expect(after.status).toBe("pending_approval");
    expect((await getDb().select().from(questionBank)).length).toBe(2);
    const [ap] = await getDb().select().from(approvals);
    expect(ap).toMatchObject({ kind: "application", tier: "A", entityRef: { kind: "application", id: app.id } });
    expect(ap!.payload).toMatchObject({
      company: "Acme",
      pdfArtifactId: expect.any(String),
      audit: { verdict: "pass" },
      diffHunks: expect.any(Number),
    });
    const notify = await getPool().query("select payload from notifications where kind = 'approval'");
    expect(notify.rows[0].payload).toMatchObject({ approvalId: ap!.id, attachments: [ap!.payload.pdfArtifactId] });

    // Approve → application approved (Phase 8 applies it).
    await decideAndApply(ap!.id, { status: "approved", via: "dashboard" });
    await applyApproval(ap!.id);
    expect((await getApplication(app.id))!.status).toBe("approved");
  });

  it("loops back to the Tailor when the audit catches a fabricated skill, then ships the fixed version", async () => {
    const s = await seedSampleCandidate({});
    mock.route(RESEARCHER, submit(BRIEF));
    mock.route(
      TAILOR,
      ...tailorRun(TRAP_OPS),
      ...tailorRun([
        {
          op: "rewrite_bullet",
          id: "b-nw-3",
          text: "Built a Kafka-based fraud signal pipeline processing 2M events/day with p99 under 400 ms.",
          factRefs: ["f_aaa003"],
        },
      ]),
    );
    mock.route(AUDITOR, PASS, PASS);
    const out = await buildPackage({ matchId: s.matchId }, { fetch: offline });
    expect(out.status).toBe("pending_approval");
    const second = JSON.stringify(mock.requestsFor(TAILOR)[4]!.body.messages);
    expect(second).toContain("The Truth Auditor rejected the previous attempt");
    expect(second).toContain("skill_not_in_kb");
    expect(second).toContain("Kubernetes");
    const app = (await getApplication(out.applicationId!))!;
    const shipped = claimNodes(revisionAst((await getRevision(app.resumeRevisionId!))!))
      .map((c) => c.text)
      .join("\n");
    expect(shipped).not.toMatch(/kubernetes/i);
    expect(app.audit).toMatchObject({ verdict: "pass" });
  });

  it("never publishes a package that keeps failing the audit: needs_human, no approval", async () => {
    const s = await seedSampleCandidate({});
    await patchSetting("packaging", (p) => ({ ...p, maxAuditLoops: 1 }));
    mock.route(RESEARCHER, submit(BRIEF));
    mock.route(TAILOR, ...tailorRun(TRAP_OPS), ...tailorRun([{ op: "drop_bullet", id: "b-fa-1" }]));
    mock.route(AUDITOR, PASS, PASS);
    const out = await buildPackage({ matchId: s.matchId }, { fetch: offline });
    expect(out).toMatchObject({ status: "needs_human", reason: "audit_failed" });
    expect(await getDb().select().from(approvals)).toHaveLength(0);
    const app = (await getApplication(out.applicationId!))!;
    expect(app.audit).toMatchObject({ verdict: "fail" });
    expect(mock.requestsFor(TAILOR)).toHaveLength(8);
  });

  it("writes a cover letter as its own document when required, audits it, and reuses the cached research", async () => {
    const s = await seedSampleCandidate({});
    await patchSetting("packaging", (p) => ({ ...p, letter: "always" }));
    await getDb()
      .insert(researchBriefs)
      .values({ companyId: s.companyId, companyName: "Acme", brief: BRIEF, sources: BRIEF.sources });
    const letter = {
      recipient: null,
      paragraphs: [
        { text: "I'm applying for the Senior Analytics Engineer role at Acme.", factRefs: ["f_exp001"] },
        {
          text: "At Northwind Payments I led a 4-person team that shipped a self-serve metrics layer used by 300+ analysts.",
          factRefs: ["f_aaa002"],
        },
        {
          text: "I also cut warehouse cost 38% by moving 120 Airflow DAGs to dbt on Snowflake.",
          factRefs: ["f_aaa001"],
        },
      ],
    };
    mock.route(TAILOR, ...tailorRun(GOOD_OPS, letter));
    mock.route(AUDITOR, PASS);
    const out = await buildPackage({ matchId: s.matchId }, { fetch: offline });
    expect(out.status).toBe("pending_approval");
    expect(mock.requestsFor(RESEARCHER)).toHaveLength(0);
    const app = (await getApplication(out.applicationId!))!;
    const doc = (await getDocument(app.letterDocumentId!))!;
    expect(doc).toMatchObject({ kind: "letter", templateName: "letter" });
    expect(app.letterCompilationId).toBeTruthy();
    const audited = JSON.stringify(mock.requestsFor(AUDITOR)[0]!.body.messages);
    expect(audited).toContain("letter letter:p2 cites [f_aaa002]");
    const [ap] = await getDb().select().from(approvals);
    expect(ap!.payload).toMatchObject({ letterPdfArtifactId: expect.any(String) });
  });

  it("queues tier-A packages after scoring; rejection records the learning signal; re-builds are idempotent", async () => {
    const s = await seedSampleCandidate({});
    const score: MatchScore = {
      eligibility: "eligible",
      eligibilityReason: "remote, India ok",
      score: 0,
      subscores: {
        trackAlignment: 24,
        skillsCoverage: 22,
        seniorityFit: 13,
        domainRelevance: 9,
        locationFit: 10,
        compFit: 4,
        companySignal: 8,
      },
      mustHaveGaps: [],
      strengths: [],
      redFlags: [],
      pivotAngle: "x",
      keywords: [],
      confidence: 0.9,
    };
    await applyScore(s.matchId, score, null);
    expect(await queued("package.build")).toEqual([{ matchId: s.matchId }]);

    mock.route(RESEARCHER, submit(BRIEF));
    mock.route(TAILOR, ...tailorRun(GOOD_OPS));
    mock.route(AUDITOR, PASS);
    const out = await buildPackage({ matchId: s.matchId }, { fetch: offline });
    expect(out.status).toBe("pending_approval");
    expect(await buildPackage({ matchId: s.matchId }, { fetch: offline })).toMatchObject({
      status: "skipped",
      reason: "already pending_approval",
    });
    expect(await getDb().select().from(applications)).toHaveLength(1);

    const [ap] = await getDb().select().from(approvals);
    await decideAndApply(ap!.id, { status: "rejected", via: "telegram", reasonChip: "seniority" });
    await applyApproval(ap!.id);
    expect((await getApplication(out.applicationId!))!.status).toBe("rejected_by_user");
    const [m] = await getDb().select().from(matches).where(eq(matches.id, s.matchId));
    expect(m).toMatchObject({ userVerdict: "skip", verdictReason: "seniority" });
  });

  it("rebuilds an approved package before it is applied, and asks for approval again (ADR 011)", async () => {
    const s = await seedSampleCandidate({});
    mock.route(RESEARCHER, submit(BRIEF));
    mock.route(TAILOR, ...tailorRun(GOOD_OPS));
    mock.route(AUDITOR, PASS);
    const out = await buildPackage({ matchId: s.matchId }, { fetch: offline });
    const [ap] = await getDb().select().from(approvals);
    await decideAndApply(ap!.id, { status: "approved", via: "telegram" });
    await applyApproval(ap!.id);
    const id = out.applicationId!;
    expect((await getApplication(id))!.status).toBe("approved");
    // Not while its apply job waits or runs.
    await expect(repackageApplication(id, "older layout rules")).rejects.toThrow(/apply job/);
    await getPool().query("update pgboss.job set state = 'completed' where name = 'browser'");

    await repackageApplication(id, "older layout rules");
    expect((await getApplication(id))!.status).toBe("packaging");
    expect(await queued("package.build")).toContainEqual({ matchId: s.matchId, force: true });
    mock.route(TAILOR, ...tailorRun(GOOD_OPS));
    mock.route(AUDITOR, PASS);
    expect(await buildPackage({ matchId: s.matchId, force: true }, { fetch: offline })).toMatchObject({
      status: "pending_approval",
      applicationId: id,
    });
    expect(await getDb().select().from(approvals)).toHaveLength(2);

    // Past submission there is nothing to rebuild.
    await getDb().update(applications).set({ status: "submitted" }).where(eq(applications.id, id));
    await expect(repackageApplication(id, "again")).rejects.toThrow(/only before applying/);
  });

  it("learns style notes from edits and injects them into the Tailor's context", async () => {
    for (let i = 0; i < 3; i++)
      await recordStyleEdit("resume", `Spearheaded synergy initiative ${i}`, `Led initiative ${i}`);
    expect(await recordStyleEdit("resume", "same", "same")).toBe(false);
    expect(await queued("style.summarize")).toEqual([{ kind: "resume" }]);
    mock.route(
      STYLE,
      text(JSON.stringify({ notes: ["Never use 'spearheaded' or 'synergy'", "Prefer plain verbs like 'led'"] })),
    );
    const r = await summarizeStyle("resume");
    expect(r.notes).toHaveLength(2);
    expect((await getSetting("style_notes")).resume).toEqual([
      "Never use 'spearheaded' or 'synergy'",
      "Prefer plain verbs like 'led'",
    ]);
    expect((await getSetting("style_edits")).filter((e) => e.kind === "resume")).toHaveLength(0);
    expect(await styleContext(["resume"])).toContain("Never use 'spearheaded'");

    const s = await seedSampleCandidate({});
    mock.route(RESEARCHER, submit(BRIEF));
    mock.route(TAILOR, ...tailorRun(GOOD_OPS));
    mock.route(AUDITOR, PASS);
    await buildPackage({ matchId: s.matchId }, { fetch: offline });
    expect(JSON.stringify(mock.requestsFor(TAILOR)[0]!.body.messages)).toContain(
      "Never use 'spearheaded' or 'synergy'",
    );
  });
});
