import { FactKind } from "@hh/core";
import {
  applications,
  buildMasterProfile,
  eq,
  getDb,
  jobPostings,
  listFacts,
  matches,
  profileToContext,
  researchBriefs,
  tracks,
} from "@hh/db";
import { defineAgent, runAgent, tool } from "@hh/llm";
import {
  applyPatch,
  type Compilation,
  commitRevision,
  compileRevision,
  type FactInfo,
  headRevision,
  LockedError,
  PatchOp,
  revisionAst,
  walkNodes,
} from "@hh/resume";
import type { FitReport } from "@hh/resume/fit";
import type { LintReport } from "@hh/resume/lint";
import { z } from "zod";
import { prompt } from "./prompts";
import { registerAgent } from "./registry";
import { styleContext } from "./style";

export const TailorInput = z.object({
  applicationId: z.string(),
  letterNeeded: z.boolean().default(false),
  auditFeedback: z.array(z.string()).default([]),
});
export type TailorInput = z.infer<typeof TailorInput>;

export const LetterDraft = z.object({
  recipient: z.string().nullable().describe('e.g. "Hiring team, Acme" or null'),
  paragraphs: z.array(z.object({ text: z.string(), factRefs: z.array(z.string()) })),
});
export type LetterDraft = z.infer<typeof LetterDraft>;

export const TailorResult = z.object({
  changes: z.string().describe("What you changed and why, in 2 to 5 short lines"),
  letter: LetterDraft.nullable(),
  coveredKeywords: z.array(z.string()),
  missingKeywords: z.array(z.string()).describe("Posting keywords the facts do not support (left out on purpose)"),
  notes: z.string(),
});
export type TailorResult = z.infer<typeof TailorResult>;

export interface PackageContext {
  app: typeof applications.$inferSelect;
  posting: typeof jobPostings.$inferSelect;
  match: typeof matches.$inferSelect | null;
  track: typeof tracks.$inferSelect | null;
  rationale: {
    keywords?: string[];
    mustHaveGaps?: string[];
    strengths?: string[];
    pivotAngle?: string;
    redFlags?: string[];
  };
}

export async function loadPackageContext(applicationId: string): Promise<PackageContext> {
  const [app] = await getDb().select().from(applications).where(eq(applications.id, applicationId)).limit(1);
  if (!app) throw new Error(`application ${applicationId} not found`);
  const [posting] = await getDb().select().from(jobPostings).where(eq(jobPostings.id, app.postingId)).limit(1);
  if (!posting) throw new Error(`posting ${app.postingId} not found`);
  const [match] = app.matchId ? await getDb().select().from(matches).where(eq(matches.id, app.matchId)).limit(1) : [];
  const [track] = app.trackId ? await getDb().select().from(tracks).where(eq(tracks.id, app.trackId)).limit(1) : [];
  return {
    app,
    posting,
    match: match ?? null,
    track: track ?? null,
    rationale: (match?.rationale ?? {}) as PackageContext["rationale"],
  };
}

/** Compact fit + lint summary for the agent (and the package card). */
export function summarizeCompilation(c: Compilation) {
  const fit = c.fitReport as FitReport | null;
  const lint = c.lintReport as LintReport | null;
  return {
    compilationId: c.id,
    status: c.status,
    pages: c.pages,
    pageBudget: fit?.pageBudget ?? null,
    violations: fit?.violations.map((v) => `${v.code}${v.id ? ` (${v.id})` : ""}: ${v.detail}`) ?? [],
    warnings: fit?.warnings.map((v) => `${v.code}${v.id ? ` (${v.id})` : ""}: ${v.detail}`) ?? [],
    fitSteps: fit?.steps.map((s) => `${s.step}: ${s.pages}p ${s.ok ? "ok" : "fail"}`) ?? [],
    lint: lint
      ? { ok: lint.ok, issues: lint.issues.map((i) => `${i.severity}: ${i.message}`), keywords: lint.keywords ?? null }
      : null,
    error: c.error ?? null,
  };
}

export async function factInfoMap(): Promise<Map<string, FactInfo>> {
  return new Map((await listFacts()).map((f) => [f.ref, { ref: f.ref, kind: f.kind, verified: f.verified }]));
}

export const tailorAgent = defineAgent({
  name: "tailor",
  prompt: prompt("tailor"),
  output: TailorResult,
  limits: { maxIterations: 30, maxCostUsd: 1.5 },
  maxTokens: 24_000,
  stream: true,
  contextEditing: true,
  tools: (_ctx, input: TailorInput) => {
    const docId = async () => {
      const { app } = await loadPackageContext(input.applicationId);
      if (!app.resumeDocumentId) throw new Error("the application has no job fork yet");
      return app.resumeDocumentId;
    };
    return [
      tool({
        name: "get_posting",
        description:
          "The posting (title, company, location, description) and the scorer's view: keywords, must-have gaps the candidate lacks, strengths, pivot angle.",
        input: z.object({}),
        run: async () => {
          const { posting, rationale } = await loadPackageContext(input.applicationId);
          return {
            title: posting.title,
            company: posting.companyName,
            workplace: posting.workplace,
            locations: posting.locations,
            atsType: posting.atsType,
            description: posting.descriptionMd.slice(0, 14_000),
            keywords: rationale.keywords ?? [],
            mustHaveGapsTheCandidateLacks: rationale.mustHaveGaps ?? [],
            strengths: rationale.strengths ?? [],
            pivotAngle: rationale.pivotAngle ?? null,
          };
        },
      }),
      tool({
        name: "get_research",
        description: "The research brief on the company and role (company, news, talking points, role angle).",
        input: z.object({}),
        run: async () => {
          const { app } = await loadPackageContext(input.applicationId);
          if (!app.researchBriefId) return { brief: null };
          const [b] = await getDb()
            .select()
            .from(researchBriefs)
            .where(eq(researchBriefs.id, app.researchBriefId))
            .limit(1);
          return { brief: b?.brief ?? null };
        },
      }),
      tool({
        name: "get_facts",
        description:
          "The candidate's facts you may cite (ref, kind, verified, body). Filter by kinds and/or a search term.",
        input: z.object({ kinds: z.array(FactKind).nullable(), search: z.string().nullable() }),
        run: async (q) => {
          const rows = await listFacts({ kinds: q.kinds ?? undefined, search: q.search ?? undefined });
          return rows
            .filter((f) => f.kind !== "constraint")
            .map((f) => ({ ref: f.ref, kind: f.kind, verified: f.verified, body: f.body }));
        },
      }),
      tool({
        name: "read_resume",
        description: "The job fork's current RMD source (ids, fact refs, prio and lock attributes) and its outline.",
        input: z.object({}),
        run: async () => {
          const head = await headRevision(await docId());
          const outline = [...walkNodes(revisionAst(head))].map((n) => ({
            id: n.id,
            kind: n.kind,
            parent: n.parentId,
            prio: "attrs" in n.node ? ((n.node.attrs as Record<string, string>).prio ?? null) : null,
            locked: "attrs" in n.node ? (n.node.attrs as Record<string, string>).lock !== undefined : false,
          }));
          return { revisionId: head.id, rmd: head.contentMd, outline };
        },
      }),
      tool({
        name: "apply_resume_patch",
        description:
          "Apply patch operations to the job fork (one new revision). Returns each op's result; rejected ops change nothing.",
        input: z.object({ ops: z.array(PatchOp).min(1), message: z.string().describe("One-line revision message") }),
        run: async ({ ops, message }) => {
          const id = await docId();
          const head = await headRevision(id);
          const { ast, results } = applyPatch(revisionAst(head), ops, await factInfoMap());
          if (!results.some((r) => r.ok)) return { committed: false, results };
          try {
            const rev = await commitRevision(id, { ast }, { author: "agent:tailor", message });
            return { committed: true, revisionId: rev.id, results };
          } catch (e) {
            if (e instanceof LockedError) return { committed: false, error: e.message, results };
            throw e;
          }
        },
      }),
      tool({
        name: "compile_and_fit",
        description:
          "Compile the job fork with the routed template and run the fit ladder (a little less spacing, then type and margins down to the readability floors of 10.5 pt and 0.7 in). Returns ok or fit_failed with violations, plus the ATS lint and keyword coverage.",
        input: z.object({}),
        run: async () => {
          const { posting, rationale } = await loadPackageContext(input.applicationId);
          const head = await headRevision(await docId());
          const c = await compileRevision(head.id, {
            atsType: posting.atsType,
            keywords: rationale.keywords ?? [],
            autofit: true,
          });
          const s = summarizeCompilation(c);
          return c.status === "fit_failed"
            ? {
                ...s,
                next: "It does not fit at a readable size. Cut content: drop_bullet (lowest prio, not tied to must-haves, older roles first), then drop_entry or drop_section for what adds least to this role (projects, school-level education, old short unrelated roles), then shorter rewrite_bullet. Compile again.",
              }
            : s;
        },
      }),
    ];
  },
  context: async () => {
    const profile = await buildMasterProfile();
    const style = await styleContext(["resume", "letter"]);
    return [profileToContext(profile), style].filter(Boolean).join("\n\n");
  },
  task: async (input: TailorInput) => {
    const { posting, track, rationale } = await loadPackageContext(input.applicationId);
    return [
      `Tailor the job fork for: ${posting.title} at ${posting.companyName}.`,
      track
        ? `Track: ${track.title}. Resume angle: ${String((track.hypothesis as { resumeAngle?: string }).resumeAngle ?? "")}`
        : "",
      rationale.pivotAngle ? `Scorer's pivot angle: ${rationale.pivotAngle}` : "",
      rationale.mustHaveGaps?.length
        ? `Must-haves the candidate LACKS (never claim these): ${rationale.mustHaveGaps.join("; ")}`
        : "",
      input.letterNeeded
        ? "A cover letter IS needed: write `letter`."
        : "No cover letter is needed: set `letter` to null.",
      input.auditFeedback.length
        ? `\nThe Truth Auditor rejected the previous attempt. Fix every item:\n${input.auditFeedback.map((f) => `- ${f}`).join("\n")}`
        : "",
    ]
      .filter(Boolean)
      .join("\n");
  },
});

export async function runTailor(input: TailorInput, opts: { parentRunId?: string | null } = {}) {
  return runAgent(tailorAgent, TailorInput.parse(input), {
    entityRef: { kind: "application", id: input.applicationId },
    parentRunId: opts.parentRunId ?? null,
  });
}

registerAgent({
  name: "tailor",
  description: "A7: tailor the job fork to the posting with fact-cited patch ops, fit it, and draft the letter.",
  input: TailorInput,
  run: (input, opts) =>
    runAgent(tailorAgent, input, { entityRef: { kind: "application", id: input.applicationId }, ...opts }),
});
