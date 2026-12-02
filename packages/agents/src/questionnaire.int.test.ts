import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BrowserManager } from "@hh/browser";
import { startPracticeRange } from "@hh/browser/testing/range-server";
import { ActionGateway, nextOpenQuestion, type PreparedQuestion } from "@hh/core";
import {
  actionLog,
  answerQuestion,
  attachResume,
  closeDb,
  eq,
  finishQuestionnaire,
  getArtifact,
  getBoss,
  getDb,
  getQuestionnaire,
  getSetting,
  humanTasks,
  keyValueMap,
  listFacts,
  PgGatewayStore,
  profileImports,
  readArtifactFile,
  reopenWithQuestions,
  setSetting,
  startQuestionnaire,
  stopBoss,
  storeArtifact,
} from "@hh/db";
import { resetTestDb } from "@hh/db/testing";
import { setAnthropicFactory } from "@hh/llm";
import { MockAnthropic, text } from "@hh/llm/testing/mock-anthropic";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OWN_PROFILE_PAGES } from "./linkedin";
import type { ProfileExtraction } from "./profile-builder";
import {
  finishQuestionnaireWork,
  interpretAnswer,
  type MergedProfile,
  prepareQuestionnaire,
  questionnaireImport,
  questionnaireReadLinkedIn,
  REQUIRED_LOGISTICS,
} from "./questionnaire";

const A1 = "# A1 Profile Builder";
const A2 = "# A2 Profile questionnaire";

const base = (start: string, extra: Partial<ProfileExtraction> = {}): ProfileExtraction => ({
  basics: {
    name: "Priya Raman",
    headline: "Senior Data Engineer",
    email: "priya.raman@example.com",
    phone: null,
    location: "Bengaluru, India",
    summary: null,
  },
  links: [],
  experiences: [
    {
      title: "Senior Data Engineer",
      org: "Northwind Payments",
      location: "Bengaluru",
      start,
      end: "Present",
      employmentType: "Full-time",
      tools: ["Kafka", "Spark"],
      achievements: [
        {
          text: "Built the Kafka and Spark streaming platform behind real-time fraud detection.",
          quote: null,
          metricValue: null,
          metricUnit: null,
          skills: ["Kafka"],
        },
      ],
    },
    {
      title: "Data Engineer",
      org: "Contoso Retail",
      location: "Pune",
      start: "2017-07",
      end: "2021-02",
      employmentType: "Full-time",
      tools: ["Airflow", "dbt"],
      achievements: [],
    },
  ],
  skills: [
    { name: "Spark", category: "Data", years: null },
    { name: "Kafka", category: "Data", years: null },
  ],
  education: [
    {
      degree: "B.Tech",
      field: "Computer Science",
      institution: "Anna University",
      start: "2011",
      end: "2015",
      grade: null,
    },
  ],
  certifications: [],
  projects: [],
  publications: [],
  awards: [],
  logistics: { noticePeriodDays: null, currentCtc: null, expectedCtc: null },
  confidence: 0.9,
  warnings: [],
  ...extra,
});

const resumeEx = base("Mar 2021");
const linkedinEx = base("Jan 2021", {
  certifications: [{ name: "AWS Certified Data Analytics – Specialty", issuer: "AWS", date: "Aug 2019" }],
});

function merged(): MergedProfile {
  const m = base("2021-03") as unknown as MergedProfile;
  m.experiences = m.experiences.map((e) => ({ ...e, src: "both" as const }));
  m.skills = m.skills.map((x) => ({ ...x, src: "both" as const }));
  m.education = m.education.map((x) => ({ ...x, src: "both" as const }));
  m.certifications = [
    { name: "AWS Certified Data Analytics – Specialty", issuer: "AWS", date: "2019-08", src: "linkedin" },
  ];
  return m;
}

const w = (type: PreparedQuestion["widget"]["type"], extra: Partial<PreparedQuestion["widget"]> = {}) => ({
  type,
  options: null,
  unit: null,
  currency: null,
  placeholder: null,
  ...extra,
});

const QUESTIONS: PreparedQuestion[] = [
  {
    id: "target-roles",
    kind: "preference",
    question: "Which roles would you like us to target?",
    why: null,
    sources: null,
    widget: w("multi_select", {
      options: [
        { value: "analytics_engineer", label: "Analytics Engineer" },
        { value: "data_platform_lead", label: "Data Platform Lead" },
      ],
    }),
    target: { type: "preference", key: "target_roles" },
  },
  {
    id: "northwind-start",
    kind: "conflict",
    question: "When did you start at Northwind Payments?",
    why: "Your resume and LinkedIn differ",
    sources: { resume: "Mar 2021", linkedin: "Jan 2021" },
    widget: w("single_select", {
      options: [
        { value: "2021-03", label: "Mar 2021 (resume)" },
        { value: "2021-01", label: "Jan 2021 (LinkedIn)" },
      ],
    }),
    target: { type: "field", section: "experiences", index: 0, field: "start" },
  },
  {
    id: "aws-cert",
    kind: "gap",
    question: "Keep the AWS Data Analytics certification on your profile? It expired in 2022.",
    why: "Only LinkedIn lists it",
    sources: { resume: null, linkedin: "AWS Certified Data Analytics (expired 2022)" },
    widget: w("single_select", {
      options: [
        { value: "keep", label: "Keep it" },
        { value: "drop", label: "Leave it off" },
      ],
    }),
    target: { type: "include", section: "certifications", index: 0 },
  },
  {
    id: "notice",
    kind: "logistics",
    question: "What's your notice period?",
    why: null,
    sources: null,
    widget: w("number", { unit: "days" }),
    target: { type: "logistics", key: "notice_period_days" },
  },
  {
    id: "ctc",
    kind: "logistics",
    question: "What CTC are you looking for?",
    why: null,
    sources: null,
    widget: w("short_text"),
    target: { type: "logistics", key: "expected_ctc" },
  },
  // Dropped by sanitizing: an item that doesn't exist, and an EEO question.
  {
    id: "ghost",
    kind: "gap",
    question: "?",
    why: null,
    sources: null,
    widget: w("short_text"),
    target: { type: "include", section: "projects", index: 3 },
  },
  {
    id: "eeo",
    kind: "logistics",
    question: "Gender?",
    why: null,
    sources: null,
    widget: w("short_text"),
    target: { type: "logistics", key: "eeo_gender" },
  },
];

describe("profile questionnaire", () => {
  let mock: MockAnthropic;
  let range: Awaited<ReturnType<typeof startPracticeRange>>;
  let b: BrowserManager;
  const deps = () => ({
    gateway: new ActionGateway({ store: new PgGatewayStore() }),
    browser: b,
    base: `${range.url}/linkedin`,
  });
  const signIn = (status: "ok" | "unknown" = "ok") =>
    setSetting("browser_sessions", {
      linkedin: {
        loginUrl: "https://www.linkedin.com/login",
        checkUrl: "https://www.linkedin.com/feed/",
        status,
        lastOkAt: null,
        lastCheckAt: null,
      },
    });
  const uploadResume = async (id: string) => {
    const art = await storeArtifact("Priya Raman resume", { kind: "resume_upload", mime: "text/plain" });
    const [imp] = await getDb()
      .insert(profileImports)
      .values({ source: "resume", artifactId: art.id, filename: "priya.txt", status: "queued" })
      .returning();
    await attachResume(id, imp!.id, "priya.txt");
    return imp!.id;
  };

  beforeAll(async () => {
    range = await startPracticeRange(3796);
    b = new BrowserManager({
      profileDir: fs.mkdtempSync(path.join(os.tmpdir(), "hh-chrome-q-")),
      headless: true,
      lock: false,
    });
    await getBoss();
  });
  beforeEach(async () => {
    await resetTestDb();
    await fetch(`${range.url}/__range/reset`, { method: "POST" });
    mock = new MockAnthropic();
    setAnthropicFactory(() => mock.client());
  });
  afterEach(() => setAnthropicFactory(undefined));
  afterAll(async () => {
    await b.close();
    await range.close();
    await stopBoss();
    await closeDb();
  });

  it("reads LinkedIn, reconciles it with the resume, asks only what needs the owner, and writes the profile", async () => {
    await signIn("unknown");
    const q = await startQuestionnaire();
    expect(q.state).toMatchObject({ phase: "resume", linkedin: { status: "running" } });

    // LinkedIn: the profile and its detail pages, as text, each a profile view through the gateway.
    const read = await questionnaireReadLinkedIn(q.id, deps());
    expect(read).toMatchObject({ sections: expect.arrayContaining(["profile", "experience", "certifications"]) });
    let s = (await getQuestionnaire(q.id))!.state;
    const [liImp] = await getDb().select().from(profileImports).where(eq(profileImports.id, s.linkedin.importId!));
    const liText = readArtifactFile((await getArtifact(liImp!.artifactId!))!).toString("utf8");
    expect(liText).toContain("Jan 2021 - Present");
    expect(liText).toContain("AWS Certified Data Analytics");
    expect(liText).toContain("priya.raman@example.com");
    expect(liText).toContain("Recently: a Kafka and Spark streaming platform"); // "…see more" expanded
    expect(liText).not.toContain("People also viewed");
    expect(liText).not.toContain("## projects"); // "Nothing to see for now" pages are left out
    const views = await getDb().select().from(actionLog).where(eq(actionLog.actionType, "linkedin.profile_view"));
    expect(views).toHaveLength(1 + OWN_PROFILE_PAGES.length);
    // Reading the profile proves the session works.
    expect((await getSetting("browser_sessions")).linkedin).toMatchObject({
      status: "ok",
      lastOkAt: expect.any(String),
    });

    // Question 1: the resume. Both extractions run without writing facts.
    const resumeImport = await uploadResume(q.id);
    mock.route(A1, text(JSON.stringify(linkedinEx)), text(JSON.stringify(resumeEx)));
    await questionnaireImport(s.linkedin.importId!, q.id, "linkedin");
    expect((await getQuestionnaire(q.id))!.state.analysis.status).toBe("pending"); // still waiting for the resume
    await questionnaireImport(resumeImport, q.id, "resume");
    s = (await getQuestionnaire(q.id))!.state;
    expect(s).toMatchObject({ phase: "preparing", resume: { status: "done" }, analysis: { status: "running" } });
    expect(await listFacts()).toHaveLength(0);

    // One reconciliation prepares every question; what nobody is asked about is confirmed now.
    mock.route(A2, text(JSON.stringify({ profile: merged(), questions: QUESTIONS, notes: [] })));
    // The model left out current pay, relocation and work authorization: the standard questions are added.
    expect(await prepareQuestionnaire(q.id)).toMatchObject({ questions: 8, held: 2 });
    const reconcile = JSON.stringify(mock.requestsFor(A2)[0]!.body.messages);
    expect(reconcile).toContain("Mar 2021");
    expect(reconcile).toContain("Jan 2021");
    s = (await getQuestionnaire(q.id))!.state;
    expect(s.phase).toBe("asking");
    expect(s.questions.map((x) => x.id)).toEqual([
      "northwind-start",
      "aws-cert",
      "notice",
      "ctc",
      "current-ctc",
      "willing-to-relocate",
      "work-authorization",
      "target-roles",
    ]);
    let facts = await listFacts();
    expect(facts.find((f) => f.subject.includes("Contoso"))).toMatchObject({ verified: true, source: "resume" });
    expect(facts.find((f) => f.subject.includes("Northwind"))).toBeUndefined(); // held: a question is about it
    expect(facts.find((f) => f.kind === "certification")).toBeUndefined();
    expect((await keyValueMap("logistics")).full_name).toBe("Priya Raman");

    // A free-text answer goes to the model, which asks one follow-up; the follow-up comes next.
    await answerQuestion(q.id, "northwind-start", {
      kind: "explain",
      text: "I joined in January, the offer letter says March",
    });
    s = (await getQuestionnaire(q.id))!.state;
    expect(s.questions[0]!.followUp).toBe("pending");
    mock.route(
      A2,
      text(
        JSON.stringify({
          action: "unclear",
          value: null,
          note: null,
          followUp: {
            ...QUESTIONS[1],
            id: "x",
            question: "Which month should your profile show for Northwind Payments?",
            target: { type: "include", section: "skills", index: 0 }, // ignored: a follow-up settles its parent's target
          },
        }),
      ),
    );
    await interpretAnswer(q.id, "northwind-start");
    s = (await getQuestionnaire(q.id))!.state;
    const follow = nextOpenQuestion(s)!;
    expect(follow).toMatchObject({ id: "northwind-start-more1", kind: "followup", parentId: "northwind-start" });
    expect(follow.target).toEqual(QUESTIONS[1]!.target);
    await answerQuestion(q.id, follow.id, { kind: "value", value: "2021-01" });
    expect(((await getQuestionnaire(q.id))!.state.merged!.experiences as { start: string }[])[0]!.start).toBe(
      "2021-01",
    );

    // Keep-or-drop in words, logistics, a skip and a preference.
    await answerQuestion(q.id, "aws-cert", { kind: "explain", text: "It expired, leave it off" });
    mock.route(A2, text(JSON.stringify({ action: "drop", value: null, followUp: null, note: null })));
    await interpretAnswer(q.id, "aws-cert");
    await answerQuestion(q.id, "notice", { kind: "value", value: 60 });
    await answerQuestion(q.id, "ctc", { kind: "skip" });

    // Pay explained in words: saved as said at once, then the model turns it into money plus a note.
    const said = "It's $96000 a year now; for software roles I'd take $72000 and up";
    await answerQuestion(q.id, "current-ctc", { kind: "explain", text: said });
    expect((await keyValueMap("logistics")).current_ctc).toBe(said);
    mock.route(
      A2,
      text(
        JSON.stringify({
          action: "set",
          value: '{"amount": 96000, "currency": "usd"}',
          followUp: null,
          note: "Open to software-development roles from USD 72,000 a year.",
        }),
      ),
    );
    expect(await interpretAnswer(q.id, "current-ctc")).toMatchObject({ action: "set" });
    expect(JSON.stringify(mock.requestsFor(A2).at(-1)!.body.messages)).toContain("<widget>");
    const ctcFact = (await listFacts({ kinds: ["logistics"] })).find((f) => f.body.key === "current_ctc")!;
    expect(ctcFact).toMatchObject({
      verified: true,
      source: "interview",
      body: {
        value: { amount: 96000, currency: "USD" },
        note: "Open to software-development roles from USD 72,000 a year.",
      },
    });
    expect((await getQuestionnaire(q.id))!.state.questions.find((x) => x.id === "current-ctc")!.followUp).toBe("done");

    // Selects store their labels, picked or explained.
    await answerQuestion(q.id, "willing-to-relocate", { kind: "value", value: "international" });
    await answerQuestion(q.id, "work-authorization", {
      kind: "explain",
      text: "Only India, I'd need a visa elsewhere",
    });
    mock.route(A2, text(JSON.stringify({ action: "set", value: "india_only", followUp: null, note: null })));
    await interpretAnswer(q.id, "work-authorization");
    await answerQuestion(q.id, "target-roles", { kind: "value", value: ["analytics_engineer", "data_platform_lead"] });
    s = (await getQuestionnaire(q.id))!.state;
    expect(nextOpenQuestion(s)).toBeNull();
    expect(s.decisions).toEqual({ "certifications:0": "drop" });
    const logistics = await keyValueMap("logistics");
    expect(logistics.notice_period_days).toBe(60);
    expect(logistics.expected_ctc).toBeUndefined();
    expect(logistics.willing_to_relocate).toBe("Yes, including abroad");
    expect(logistics.work_authorization).toBe("India only: I'd need visa sponsorship to work in another country");
    expect((await keyValueMap("preference")).target_roles).toEqual(["Analytics Engineer", "Data Platform Lead"]);

    // Finishing writes the held items: Northwind with the answered date, the dropped certification left out.
    await finishQuestionnaire(q.id);
    expect((await getQuestionnaire(q.id))!.state.phase).toBe("saving");
    await finishQuestionnaireWork(q.id);
    facts = await listFacts();
    const northwind = facts.find((f) => f.subject.includes("Northwind"))!;
    expect(northwind).toMatchObject({ verified: true, source: "resume", body: { start: "2021-01", end: null } });
    expect(facts.find((f) => f.kind === "achievement")!.body.experienceRef).toBe(northwind.ref);
    expect(facts.find((f) => f.kind === "certification")).toBeUndefined();
    const done = (await getQuestionnaire(q.id))!;
    expect(done).toMatchObject({ status: "done", state: { phase: "done" } });

    // A finished questionnaire can be asked a missed question later; finishing again writes nothing twice.
    const before = (await listFacts()).length;
    const workAuth = REQUIRED_LOGISTICS.find((x) => x.id === "work-authorization")!;
    const reopened = await reopenWithQuestions(q.id, [{ ...workAuth, id: "work-authorization-2" }]);
    expect(reopened).toMatchObject({ phase: "asking", held: [] });
    expect((await getQuestionnaire(q.id))!.status).toBe("active");
    expect(nextOpenQuestion(reopened)!.id).toBe("work-authorization-2");
    await answerQuestion(q.id, "work-authorization-2", { kind: "value", value: "india_and_more" });
    await finishQuestionnaire(q.id);
    expect(await finishQuestionnaireWork(q.id)).toEqual({ written: 0 });
    expect((await listFacts()).length).toBe(before);
    expect((await keyValueMap("logistics")).work_authorization).toBe(
      "India, and I also hold a work permit for another country",
    );
    expect((await getQuestionnaire(q.id))!.status).toBe("done");
  }, 180_000);

  it("a signed-out LinkedIn ends that step without tripping the breaker; no LinkedIn means resume only", async () => {
    await signIn("ok");
    range.linkedinSelf.signedOut = true;
    const q = await startQuestionnaire();
    expect(await questionnaireReadLinkedIn(q.id, deps())).toMatchObject({
      failed: expect.stringContaining("signed out"),
    });
    expect((await getSetting("breakers")).linkedin?.tripped ?? false).toBe(false);
    expect((await getSetting("browser_sessions")).linkedin!.status).toBe("expired");
    expect(await getDb().select().from(humanTasks).where(eq(humanTasks.kind, "login"))).toHaveLength(1);
    expect((await getQuestionnaire(q.id))!.state.linkedin.status).toBe("failed");

    // Without a session, LinkedIn is skipped at the start and the resume alone gets the questions prepared.
    await resetTestDb();
    const solo = await startQuestionnaire();
    expect(solo.state.linkedin).toMatchObject({
      status: "skipped",
      reason: expect.stringContaining("isn't signed in"),
    });
    const imp = await uploadResume(solo.id);
    mock.route(A1, text(JSON.stringify(resumeEx)));
    await questionnaireImport(imp, solo.id, "resume");
    expect((await getQuestionnaire(solo.id))!.state.analysis.status).toBe("running");
    mock.route(A2, text(JSON.stringify({ profile: merged(), questions: [], notes: ["Only your resume was used."] })));
    await prepareQuestionnaire(solo.id);
    expect(JSON.stringify(mock.requestsFor(A2)[0]!.body.messages)).toContain("linkedin_unavailable");
    const facts = await listFacts();
    // No LinkedIn: every item counts as the resume's, including the certification the merge carried.
    expect(facts.find((f) => f.kind === "certification")).toMatchObject({ source: "resume", verified: true });
    // Nothing known and nothing asked: every required logistics question, the start date included.
    expect((await getQuestionnaire(solo.id))!.state.questions.map((x) => x.id)).toEqual([
      "current-ctc",
      "expected-ctc",
      "notice-period-days",
      "willing-to-relocate",
      "work-authorization",
      "earliest-start-date",
    ]);
  }, 120_000);
});
