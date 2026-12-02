import fs from "node:fs";
import path from "node:path";
import { repoRoot } from "@hh/core";
import {
  agentRuns,
  buildMasterProfile,
  closeDb,
  conversationMessages,
  conversations,
  eq,
  facts,
  getDb,
  getFact,
  keyValueMap,
  listFacts,
  profileImports,
  stopBoss,
  storeArtifact,
  updateFact,
} from "@hh/db";
import { resetTestDb } from "@hh/db/testing";
import { setAnthropicFactory } from "@hh/llm";
import { MockAnthropic, submit, text, toolUse } from "@hh/llm/testing/mock-anthropic";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { importGithub } from "./importers/github";
import { ensureInterviewConversation, resumeInterview, startInterview } from "./interviewer";
import { type ProfileExtraction, runProfileBuilder } from "./profile-builder";

const extraction: ProfileExtraction = {
  basics: {
    name: "Priya Raman",
    headline: "Senior Data Engineer",
    email: "priya.raman@example.com",
    phone: "+91 90000 11111",
    location: "Bengaluru, India",
    summary: "Data engineer with 8 years building pipelines.",
  },
  links: [{ label: "GitHub", url: "https://github.com/priyaraman-example" }],
  experiences: [
    {
      title: "Senior Data Engineer",
      org: "Northwind Payments",
      location: "Bengaluru",
      start: "Mar 2021",
      end: "Present",
      employmentType: null,
      tools: ["dbt", "Snowflake"],
      achievements: [
        {
          text: "Cut warehouse cost 38% by migrating 120 Airflow DAGs to dbt and Snowflake.",
          quote: "Cut warehouse cost 38% by migrating 120 Airflow DAGs to dbt and Snowflake.",
          metricValue: 38,
          metricUnit: "% cost reduction",
          skills: ["dbt"],
        },
      ],
    },
  ],
  skills: [
    { name: "Python", category: "Languages", years: null },
    { name: "SQL", category: "Languages", years: null },
    { name: "dbt", category: "Data", years: null },
    { name: "Airflow", category: "Data", years: null },
    { name: "Snowflake", category: "Data", years: null },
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
  certifications: [{ name: "AWS Certified Data Analytics", issuer: "AWS", date: "2022" }],
  projects: [],
  publications: [],
  awards: [],
  logistics: { noticePeriodDays: null, currentCtc: null, expectedCtc: null },
  confidence: 0.92,
  warnings: [],
};

describe("phase 2: career intake", () => {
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

  it("A1 turns an uploaded resume into unverified facts with provenance and a master RMD draft", async () => {
    const file = path.join(repoRoot(), "fixtures/resumes/01-data-engineer.txt");
    const art = await storeArtifact(fs.readFileSync(file), { kind: "resume_upload", mime: "text/plain" });
    const [imp] = await getDb()
      .insert(profileImports)
      .values({ source: "resume", artifactId: art.id, filename: "01.txt" })
      .returning();
    mock.push(text(JSON.stringify(extraction)));
    const res = await runProfileBuilder(imp!.id);
    expect(res.status).toBe("succeeded");
    expect(res.factCount).toBeGreaterThan(10);
    // The resume text reached the model; the output format was JSON schema.
    const body = mock.messageRequests[0]!.body as any;
    expect(JSON.stringify(body.messages)).toContain("Northwind Payments");
    expect(body.output_config.format.type).toBe("json_schema");

    const all = await listFacts();
    const exp = all.find((f) => f.kind === "experience")!;
    expect(exp.body).toMatchObject({ title: "Senior Data Engineer", start: "2021-03", end: null });
    expect(exp.verified).toBe(false);
    const ach = all.find((f) => f.kind === "achievement")!;
    expect(ach.body.experienceRef).toBe(exp.ref);
    expect(ach.provenance.quote).toContain("38%");
    expect(ach.provenance.runId).toBe(res.runId);
    const [done] = await getDb().select().from(profileImports).where(eq(profileImports.id, imp!.id));
    expect(done!.status).toBe("done");
    expect(done!.rmdDraft).toContain("### Senior Data Engineer | Northwind Payments");
    expect(done!.rmdDraft).toContain(`fact=${ach.ref}`);

    const p = await buildMasterProfile();
    expect(p.basics.name).toBe("Priya Raman");
    expect(p.experiences[0]!.achievements).toHaveLength(1);
    expect(p.completeness.score).toBeGreaterThan(40);
  });

  it("re-importing the same resume does not duplicate facts", async () => {
    const art = await storeArtifact("resume text", { kind: "resume_upload", mime: "text/plain" });
    const mk = async () => {
      const [imp] = await getDb().insert(profileImports).values({ source: "resume", artifactId: art.id }).returning();
      mock.push(text(JSON.stringify(extraction)));
      return runProfileBuilder(imp!.id);
    };
    await mk();
    const n1 = (await listFacts()).length;
    await mk();
    expect((await listFacts()).length).toBe(n1);
  });

  it("fact edits supersede the old fact and keep history under the same ref", async () => {
    const art = await storeArtifact("x", { kind: "resume_upload", mime: "text/plain" });
    const [imp] = await getDb().insert(profileImports).values({ source: "resume", artifactId: art.id }).returning();
    mock.push(text(JSON.stringify(extraction)));
    await runProfileBuilder(imp!.id);
    const exp = (await listFacts({ kinds: ["experience"] }))[0]!;
    const edited = await updateFact(exp.ref, { body: { title: "Lead Data Engineer" } });
    expect(edited.ref).toBe(exp.ref);
    expect(edited.verified).toBe(true);
    expect(edited.supersedesId).toBe(exp.id);
    const old = await getDb().select().from(facts).where(eq(facts.id, exp.id));
    expect(old[0]!.status).toBe("superseded");
    expect((await getFact(exp.ref))!.body.title).toBe("Lead Data Engineer");
  });

  it("A2 suspends on ask_user, the answer resumes it, and answers become facts", async () => {
    const conversationId = await ensureInterviewConversation();
    mock.push(
      toolUse("get_profile", {}),
      toolUse("ask_user", {
        question: "How big was the team you led at Northwind?",
        widget: { type: "number", unit: "people" },
      }),
    );
    const started = await startInterview({ conversationId, section: "roles" });
    expect(started.status).toBe("suspended");
    const [q] = await getDb()
      .select()
      .from(conversationMessages)
      .where(eq(conversationMessages.conversationId, conversationId));
    expect(q).toMatchObject({ kind: "question", runId: started.runId, answered: false });
    expect(q!.toolUseId).toBe(started.pending![0]!.toolUseId);

    // (The chat interview UI is gone, ADR 007; the suspend/resume path is the one the Applicant uses too.)
    const answers = { [q!.toolUseId!]: { kind: "value", value: 4 } };
    mock.push(
      toolUse("save_fact", { kind: "achievement", body: { text: "Led a team of 4 engineers", experienceRef: null } }),
      toolUse("set_preference", { kind: "logistics", key: "notice_period_days", value: 60 }),
      toolUse("complete_section", { section: "roles", summary: "Covered Northwind." }),
      submit({ section: "roles", summary: "Covered Northwind.", factsSaved: 2, openQuestions: [] }),
    );
    const done = await resumeInterview(started.runId, answers);
    expect(done.status).toBe("succeeded");
    const resumed = mock.messageRequests[2]!.body as any;
    expect(resumed.messages.at(-1).content[0]).toMatchObject({
      type: "tool_result",
      content: '{"kind":"value","value":4}',
    });

    const ach = (await listFacts({ kinds: ["achievement"] }))[0]!;
    expect(ach).toMatchObject({ source: "interview", verified: true });
    expect(ach.provenance.section).toBe("roles");
    expect((await keyValueMap("logistics")).notice_period_days).toBe(60);
    const [conv] = await getDb().select().from(conversations).where(eq(conversations.id, conversationId));
    expect((conv!.state as any).sections.roles.status).toBe("done");
    const [run] = await getDb().select().from(agentRuns).where(eq(agentRuns.id, started.runId));
    expect(run!.status).toBe("succeeded");
  });

  it("imports public GitHub repos as unverified project and skill facts", async () => {
    const fakeFetch = async () =>
      new Response(
        JSON.stringify([
          {
            name: "pipeline-kit",
            description: "dbt helpers",
            html_url: "https://github.com/u/pipeline-kit",
            language: "Python",
            fork: false,
            archived: false,
            stargazers_count: 12,
            pushed_at: new Date().toISOString(),
          },
          {
            name: "forked",
            description: null,
            html_url: "x",
            language: "Go",
            fork: true,
            archived: false,
            stargazers_count: 0,
            pushed_at: new Date().toISOString(),
          },
          {
            name: "old",
            description: null,
            html_url: "y",
            language: "Scala",
            fork: false,
            archived: false,
            stargazers_count: 0,
            pushed_at: "2015-01-01T00:00:00Z",
          },
        ]),
        { status: 200 },
      );
    const r = await importGithub("someone", fakeFetch);
    expect(r).toMatchObject({ projects: 1, skills: 2 });
    const projects = await listFacts({ kinds: ["project"] });
    expect(projects[0]).toMatchObject({ source: "github", verified: false, subject: "pipeline-kit" });
  });
});
