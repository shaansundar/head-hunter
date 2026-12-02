import fs from "node:fs";
import { type FactKind, type FactSource, normalizeYm } from "@hh/core";
import {
  and,
  buildMasterProfile,
  createFact,
  eq,
  facts,
  getArtifact,
  getDb,
  profileImports,
  publish,
  readArtifactFile,
  setKeyValueFact,
} from "@hh/db";
import { type ContentBlockParam, extract, type RunResult } from "@hh/llm";
import { profileToAst, serializeRmd } from "@hh/resume";
import mammoth from "mammoth";
import { z } from "zod";
import { prompt } from "./prompts";
import { registerAgent } from "./registry";

const N = <T extends z.ZodType>(t: T) => t.nullable();

export const ProfileExtraction = z.object({
  basics: z.object({
    name: N(z.string()),
    headline: N(z.string()),
    email: N(z.string()),
    phone: N(z.string()),
    location: N(z.string()),
    summary: N(z.string()),
  }),
  links: z.array(z.object({ label: z.string(), url: z.string() })),
  experiences: z.array(
    z.object({
      title: z.string(),
      org: z.string(),
      location: N(z.string()),
      start: N(z.string()),
      end: N(z.string()),
      employmentType: N(z.string()),
      tools: z.array(z.string()),
      achievements: z.array(
        z.object({
          text: z.string(),
          quote: N(z.string()),
          metricValue: N(z.number()),
          metricUnit: N(z.string()),
          skills: z.array(z.string()),
        }),
      ),
    }),
  ),
  skills: z.array(z.object({ name: z.string(), category: z.string(), years: N(z.number()) })),
  education: z.array(
    z.object({
      degree: z.string(),
      field: N(z.string()),
      institution: z.string(),
      start: N(z.string()),
      end: N(z.string()),
      grade: N(z.string()),
    }),
  ),
  certifications: z.array(z.object({ name: z.string(), issuer: N(z.string()), date: N(z.string()) })),
  projects: z.array(
    z.object({
      name: z.string(),
      role: N(z.string()),
      description: N(z.string()),
      url: N(z.string()),
      tech: z.array(z.string()),
    }),
  ),
  publications: z.array(z.object({ title: z.string(), venue: N(z.string()), date: N(z.string()), url: N(z.string()) })),
  awards: z.array(z.object({ title: z.string(), issuer: N(z.string()), date: N(z.string()) })),
  logistics: z.object({
    noticePeriodDays: N(z.number()),
    currentCtc: N(z.string()),
    expectedCtc: N(z.string()),
  }),
  confidence: z.number(),
  warnings: z.array(z.string()),
});
export type ProfileExtraction = z.infer<typeof ProfileExtraction>;

// Date normalization lives in core (the dashboard applies questionnaire answers too).
export { normalizeYm };

/** Builds the content blocks for a resume file: PDFs as a document block, DOCX/TXT as text. */
export async function resumeContent(filePath: string, mime: string): Promise<ContentBlockParam[]> {
  if (mime === "application/pdf") {
    return [
      {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: fs.readFileSync(filePath).toString("base64") },
      },
      { type: "text", text: "Extract the candidate profile from this resume." },
    ];
  }
  let text: string;
  if (mime.includes("wordprocessingml")) text = (await mammoth.extractRawText({ path: filePath })).value;
  else text = fs.readFileSync(filePath, "utf8");
  return [{ type: "text", text: `<resume>\n${text}\n</resume>\n\nExtract the candidate profile from this resume.` }];
}

async function existsActive(kind: FactKind, subject: string): Promise<boolean> {
  const rows = await getDb()
    .select({ id: facts.id })
    .from(facts)
    .where(and(eq(facts.kind, kind), eq(facts.subject, subject), eq(facts.status, "active")))
    .limit(1);
  return rows.length > 0;
}

/** Sections of an extraction that become one fact per item. */
export type ExtractionSection =
  | "links"
  | "experiences"
  | "skills"
  | "education"
  | "certifications"
  | "projects"
  | "publications"
  | "awards";

export interface IngestOptions {
  /** Fact source (default "resume"). */
  source?: FactSource;
  /** Per-item source, e.g. "linkedin" for an item only LinkedIn had (the questionnaire's merged profile). */
  sourceOf?: (section: ExtractionSection, index: number) => FactSource | undefined;
  /** Saved as confirmed (default false: the confirm-facts review). */
  verified?: boolean;
  /** Per-item override of `verified` (an item the owner skipped in the questionnaire stays unconfirmed). */
  verifiedOf?: (section: ExtractionSection, index: number) => boolean;
  /** Items to leave out for now (the questionnaire holds items it still has a question about). */
  skip?: (section: ExtractionSection, index: number) => boolean;
  /** Leave out the basics and logistics key/values. */
  skipBasics?: boolean;
  provenance?: Record<string, unknown>;
}

/**
 * Turns an extraction into facts. Default: unverified resume facts for the confirm-facts review. Items already in
 * the knowledge base (same kind and subject) are skipped. Returns the number of facts written.
 */
export async function ingestExtraction(
  ex: ProfileExtraction,
  sourceRef: string,
  runId: string,
  opts: IngestOptions = {},
): Promise<number> {
  let n = 0;
  const conf = Math.max(0.3, Math.min(1, ex.confidence || 0.8));
  const source = opts.source ?? "resume";
  const verified = opts.verified ?? false;
  const add = async (
    section: ExtractionSection,
    index: number,
    kind: FactKind,
    body: Record<string, unknown>,
    quote?: string | null,
  ) => {
    if (opts.skip?.(section, index)) return null;
    const { factSubject } = await import("@hh/core");
    if (await existsActive(kind, factSubject(kind, body))) return null;
    n++;
    const ok = opts.verifiedOf?.(section, index) ?? verified;
    return createFact({
      kind,
      body,
      source: opts.sourceOf?.(section, index) ?? source,
      sourceRef,
      confidence: ok ? 1 : conf,
      verified: ok,
      provenance: { runId, quote: quote ?? null, ...(opts.provenance ?? {}) },
    });
  };
  const b = ex.basics;
  if (!opts.skipBasics) {
    const kv: [string, unknown][] = [
      ["full_name", b.name],
      ["email", b.email],
      ["phone", b.phone],
      ["current_location", b.location],
      ["notice_period_days", ex.logistics.noticePeriodDays],
      ["current_ctc", ex.logistics.currentCtc],
      ["expected_ctc", ex.logistics.expectedCtc],
    ];
    const extra = { provenance: { runId, ...(opts.provenance ?? {}) }, ...(opts.verified ? { verified: true } : {}) };
    for (const [key, value] of kv) {
      if (value === null || value === undefined || value === "") continue;
      await setKeyValueFact("logistics", key, value, source, extra);
      n++;
    }
    if (b.headline) await setKeyValueFact("preference", "headline", b.headline, source, extra);
    if (b.summary) await setKeyValueFact("preference", "summary", b.summary, source, extra);
  }
  for (const [i, l] of ex.links.entries()) await add("links", i, "link", { label: l.label, url: l.url });
  for (const [i, e] of ex.experiences.entries()) {
    if (opts.skip?.("experiences", i)) continue;
    const exp = await add("experiences", i, "experience", {
      title: e.title,
      org: e.org,
      location: e.location,
      start: normalizeYm(e.start),
      end: normalizeYm(e.end),
      employmentType: e.employmentType,
      tools: e.tools,
    });
    const expRef = exp?.ref;
    for (const a of e.achievements) {
      await add(
        "experiences",
        i,
        "achievement",
        {
          text: a.text,
          experienceRef: expRef ?? null,
          metric: a.metricValue !== null && a.metricUnit ? { value: a.metricValue, unit: a.metricUnit } : null,
          skills: a.skills,
        },
        a.quote,
      );
    }
  }
  for (const [i, s2] of ex.skills.entries())
    await add("skills", i, "skill", { name: s2.name, category: s2.category, years: s2.years });
  for (const [i, e] of ex.education.entries()) {
    await add("education", i, "education", {
      degree: e.degree,
      field: e.field,
      institution: e.institution,
      start: normalizeYm(e.start),
      end: normalizeYm(e.end),
      grade: e.grade,
    });
  }
  for (const [i, c] of ex.certifications.entries())
    await add("certifications", i, "certification", { name: c.name, issuer: c.issuer, date: normalizeYm(c.date) });
  for (const [i, p] of ex.projects.entries())
    await add("projects", i, "project", {
      name: p.name,
      role: p.role,
      description: p.description,
      url: p.url,
      tech: p.tech,
    });
  for (const [i, p] of ex.publications.entries())
    await add("publications", i, "publication", {
      title: p.title,
      venue: p.venue,
      date: normalizeYm(p.date),
      url: p.url,
    });
  for (const [i, a] of ex.awards.entries())
    await add("awards", i, "award", { title: a.title, issuer: a.issuer, date: normalizeYm(a.date) });
  return n;
}

/** A1 on the text of the owner's LinkedIn profile (the questionnaire), without writing facts. */
export async function extractLinkedInProfile(importId: string, text: string) {
  return extract({
    agent: "profile_builder",
    prompt: prompt("profile_builder"),
    schema: ProfileExtraction,
    content: [
      {
        type: "text",
        text: `<linkedin_profile>\n${text}\n</linkedin_profile>\n\nThis is the candidate's own LinkedIn profile, read as page text (profile, experience, education, skills, certifications, projects and contact info pages). Ignore LinkedIn's navigation, ads, "People also viewed" and other members' content. Extract the candidate profile from it.`,
      },
    ],
    entityRef: { kind: "profile_import", id: importId },
    input: { importId, source: "linkedin", chars: text.length },
  });
}

/** Runs A1 on an uploaded resume: extract → facts → master RMD draft. */
export async function runProfileBuilder(
  importId: string,
  opts: { ingest?: boolean } = {},
): Promise<RunResult<ProfileExtraction> & { factCount: number }> {
  const [imp] = await getDb().select().from(profileImports).where(eq(profileImports.id, importId)).limit(1);
  if (!imp?.artifactId) throw new Error(`import ${importId} has no artifact`);
  const art = await getArtifact(imp.artifactId);
  if (!art) throw new Error(`artifact ${imp.artifactId} missing`);
  await getDb().update(profileImports).set({ status: "running" }).where(eq(profileImports.id, importId));
  readArtifactFile(art); // existence check
  const content = await resumeContent(art.path, art.mime);
  const res = await extract({
    agent: "profile_builder",
    prompt: prompt("profile_builder"),
    schema: ProfileExtraction,
    content,
    entityRef: { kind: "profile_import", id: importId },
    input: { importId, filename: imp.filename, mime: art.mime },
  });
  if (res.status !== "succeeded" || !res.output) {
    await getDb()
      .update(profileImports)
      .set({ status: "failed", runId: res.runId, error: res.error ?? res.status })
      .where(eq(profileImports.id, importId));
    return { ...res, factCount: 0 };
  }
  if (opts.ingest === false) {
    // The questionnaire reconciles this with LinkedIn first and writes the facts itself.
    await getDb()
      .update(profileImports)
      .set({ status: "done", runId: res.runId, extracted: res.output, factCount: 0 })
      .where(eq(profileImports.id, importId));
    await publish({ type: "profile.imported", importId, factCount: 0 });
    return { ...res, factCount: 0 };
  }
  const factCount = await ingestExtraction(res.output, importId, res.runId);
  const profile = await buildMasterProfile();
  const rmd = serializeRmd(profileToAst(profile));
  await getDb()
    .update(profileImports)
    .set({ status: "done", runId: res.runId, extracted: res.output, rmdDraft: rmd, factCount })
    .where(eq(profileImports.id, importId));
  await publish({ type: "profile.imported", importId, factCount });
  return { ...res, factCount };
}

registerAgent({
  name: "profile_builder",
  description: "A1: resume → MasterProfile facts and a master RMD draft.",
  input: z.object({ importId: z.string() }),
  run: (input) => runProfileBuilder(input.importId),
});
