import fs from "node:fs";
import path from "node:path";
import { repoRoot } from "@hh/core";
import { companies, eq, facts as factsTable, getDb, jobPostings, matches, tracks } from "@hh/db";
import { createDocument } from "@hh/resume";

/** The sample candidate behind packages/resume/fixtures/sample.rmd, with facts whose refs match its `fact=` attrs. */
export const SAMPLE_FACTS: { ref: string; kind: string; body: Record<string, unknown>; verified?: boolean }[] = [
  {
    ref: "f_exp001",
    kind: "experience",
    body: {
      title: "Senior Data Engineer",
      org: "Northwind Payments",
      location: "Bengaluru",
      start: "2021-03",
      end: null,
      domain: "fintech",
    },
  },
  {
    ref: "f_exp002",
    kind: "experience",
    body: {
      title: "Data Engineer",
      org: "Contoso Retail",
      location: "Pune",
      start: "2017-07",
      end: "2021-02",
      domain: "e-commerce",
    },
  },
  {
    ref: "f_exp003",
    kind: "experience",
    body: { title: "Software Engineer", org: "Fabrikam Labs", location: "Chennai", start: "2015-06", end: "2017-06" },
  },
  {
    ref: "f_aaa001",
    kind: "achievement",
    body: {
      text: "Cut warehouse cost 38% by migrating 120 Airflow DAGs to dbt + Snowflake",
      experienceRef: "f_exp001",
      metric: { value: 38, unit: "%", what: "warehouse cost" },
      skills: ["dbt", "Snowflake", "Airflow"],
    },
  },
  {
    ref: "f_aaa002",
    kind: "achievement",
    body: {
      text: "Led a 4-person team shipping the self-serve metrics layer used by 300+ analysts",
      experienceRef: "f_exp001",
      skills: ["dbt", "LookML"],
    },
  },
  {
    ref: "f_aaa003",
    kind: "achievement",
    body: {
      text: "Built a Kafka-based fraud signal pipeline processing 2M events/day with p99 latency under 400 ms",
      experienceRef: "f_exp001",
      skills: ["Kafka"],
    },
  },
  {
    ref: "f_aaa004",
    kind: "achievement",
    body: {
      text: "Designed the order analytics star schema in Redshift serving 40 dashboards",
      experienceRef: "f_exp002",
      skills: ["Redshift"],
    },
  },
  {
    ref: "f_aaa005",
    kind: "achievement",
    body: {
      text: "Reduced nightly ETL runtime from 6 hours to 90 minutes with Spark partition tuning",
      experienceRef: "f_exp002",
      skills: ["Spark"],
    },
  },
  {
    ref: "f_aaa006",
    kind: "achievement",
    body: {
      text: "Built REST APIs in Python and Flask for an internal inventory tool",
      experienceRef: "f_exp003",
      skills: ["Python", "Flask"],
    },
  },
  { ref: "f_aaa007", kind: "skill", body: { name: "Python, SQL, Scala", category: "Languages" } },
  {
    ref: "f_aaa008",
    kind: "skill",
    body: { name: "dbt, Airflow, Spark, Kafka, Snowflake, Redshift", category: "Data" },
  },
  { ref: "f_aaa009", kind: "skill", body: { name: "AWS, GCP", category: "Cloud" } },
  {
    ref: "f_aaa010",
    kind: "achievement",
    body: { text: "Mentored two junior analysts into analytics engineering roles", experienceRef: "f_exp001" },
  },
  {
    ref: "f_edu001",
    kind: "education",
    body: { degree: "B.Tech", field: "Computer Science", institution: "Anna University", start: "2011", end: "2015" },
  },
  { ref: "f_lnk001", kind: "link", body: { label: "LinkedIn", url: "https://linkedin.com/in/priya-raman-example" } },
  { ref: "f_lnk002", kind: "link", body: { label: "GitHub", url: "https://github.com/priyaraman-example" } },
  { ref: "f_log001", kind: "logistics", body: { key: "full_name", value: "Priya Raman" } },
  { ref: "f_log002", kind: "logistics", body: { key: "email", value: "priya.raman@example.com" } },
  { ref: "f_log003", kind: "logistics", body: { key: "phone", value: "+91 90000 11111" } },
  { ref: "f_log004", kind: "logistics", body: { key: "current_location", value: "Bengaluru, Karnataka, India" } },
  { ref: "f_log005", kind: "logistics", body: { key: "notice_period_days", value: 60 } },
  { ref: "f_log006", kind: "logistics", body: { key: "willing_to_relocate", value: false } },
  { ref: "f_log007", kind: "logistics", body: { key: "eeo_gender", value: "Decline to self-identify" } },
  { ref: "f_log008", kind: "logistics", body: { key: "eeo_veteran", value: "I am not a protected veteran" } },
];

export const SAMPLE_RMD = () =>
  fs.readFileSync(path.join(repoRoot(), "packages", "resume", "fixtures", "sample.rmd"), "utf8");

function subject(kind: string, body: Record<string, unknown>): string {
  return String(body.title ?? body.text ?? body.name ?? body.key ?? body.label ?? body.degree ?? kind).slice(0, 120);
}

/**
 * Seeds the sample candidate, an active track with a track master (sample.rmd), and one posting + scored match.
 * Test and eval helper only (callers run on a *_test database).
 */
export async function seedSampleCandidate(posting: {
  company?: string;
  title?: string;
  description?: string;
  applyUrl?: string | null;
  atsType?: string | null;
  keywords?: string[];
  mustHaveGaps?: string[];
  tier?: string;
}) {
  await getDb()
    .insert(factsTable)
    .values(
      SAMPLE_FACTS.map((f) => ({
        ref: f.ref,
        kind: f.kind,
        subject: subject(f.kind, f.body),
        body: f.body,
        source: "resume",
        verified: f.verified ?? true,
        confidence: 1,
      })),
    )
    .onConflictDoNothing();
  const [track] = await getDb()
    .insert(tracks)
    .values({
      title: "Analytics Engineer",
      family: "Data",
      seniority: "IC4",
      status: "active",
      hypothesis: { resumeAngle: "Lead with the metrics layer and dbt migration" },
      search: { titles: ["Analytics Engineer"], keywords: [], exclude: [], seniorityTerms: [] },
    })
    .returning();
  const { doc } = await createDocument({
    kind: "track",
    title: "Analytics Engineer (track master)",
    contentMd: SAMPLE_RMD(),
    trackId: track!.id,
  });
  await getDb().update(tracks).set({ resumeDocumentId: doc.id }).where(eq(tracks.id, track!.id));
  const company = posting.company ?? "Acme";
  const [co] = await getDb().insert(companies).values({ name: company, nameNorm: company.toLowerCase() }).returning();
  const [p] = await getDb()
    .insert(jobPostings)
    .values({
      companyId: co!.id,
      companyName: company,
      title: posting.title ?? "Senior Analytics Engineer",
      titleNorm: (posting.title ?? "Senior Analytics Engineer").toLowerCase(),
      descriptionMd:
        posting.description ??
        "We need an analytics engineer with dbt, Snowflake and Looker. Experience with Kubernetes is a must.",
      applyUrl: posting.applyUrl ?? null,
      atsType: posting.atsType ?? null,
      fingerprint: `${company}-${Math.random().toString(36).slice(2)}`,
      status: "shortlisted",
      eligibility: "eligible",
      workplace: "remote",
    })
    .returning();
  const [m] = await getDb()
    .insert(matches)
    .values({
      postingId: p!.id,
      trackId: track!.id,
      score: 84,
      tier: posting.tier ?? "A",
      eligibility: "eligible",
      status: "scored",
      rationale: {
        keywords: posting.keywords ?? ["dbt", "Snowflake", "Looker", "Kubernetes"],
        mustHaveGaps: posting.mustHaveGaps ?? ["Kubernetes"],
        strengths: ["metrics layer [f_aaa002]"],
        pivotAngle: "Lead with the self-serve metrics layer",
      },
    })
    .returning();
  return { trackId: track!.id, trackDocId: doc.id, postingId: p!.id, matchId: m!.id, companyId: co!.id };
}
