import { and, companies, desc, eq, getDb, gte, ilike, jobPostings, or, researchBriefs } from "@hh/db";
import { defineAgent, emptyTotals, runAgent, tool } from "@hh/llm";
import { z } from "zod";
import { prompt } from "./prompts";
import { registerAgent } from "./registry";

export const ResearchBrief = z.object({
  company: z.object({
    name: z.string(),
    oneLiner: z.string(),
    products: z.array(z.string()),
    stage: z.string().nullable(),
    size: z.string().nullable(),
    hq: z.string().nullable(),
  }),
  recentNews: z.array(z.object({ headline: z.string(), date: z.string().nullable(), url: z.string() })),
  techAndTeam: z.array(z.string()),
  roleAngle: z.string(),
  talkingPoints: z.array(z.string()),
  cultureSignals: z.array(z.string()),
  risks: z.array(z.string()),
  remoteForIndia: z.string().nullable(),
  sources: z.array(z.object({ url: z.string(), title: z.string().nullable() })),
});
export type ResearchBrief = z.infer<typeof ResearchBrief>;

export const ResearchInput = z.object({ postingId: z.string(), force: z.boolean().optional() });
export type ResearchInput = z.infer<typeof ResearchInput>;

/** Briefs are reused per company for this long (company facts change slowly; the role angle is re-derived by the Tailor). */
export const RESEARCH_TTL_DAYS = 30;

async function loadPosting(postingId: string) {
  const [p] = await getDb().select().from(jobPostings).where(eq(jobPostings.id, postingId)).limit(1);
  if (!p) throw new Error(`posting ${postingId} not found`);
  return p;
}

export const researcherAgent = defineAgent({
  name: "researcher",
  prompt: prompt("researcher"),
  output: ResearchBrief,
  limits: { maxIterations: 16, maxCostUsd: 1 },
  maxTokens: 16_000,
  stream: true,
  serverTools: ["web_search", "web_fetch"],
  tools: (_ctx, input: ResearchInput) => [
    tool({
      name: "get_company",
      description: "The company record the system has (domain, ATS, size, notes) and up to 15 other roles seen there.",
      input: z.object({}),
      run: async () => {
        const p = await loadPosting(input.postingId);
        const [c] = p.companyId
          ? await getDb().select().from(companies).where(eq(companies.id, p.companyId)).limit(1)
          : [];
        const roles = await getDb()
          .select({ title: jobPostings.title, status: jobPostings.status, firstSeenAt: jobPostings.firstSeenAt })
          .from(jobPostings)
          .where(p.companyId ? eq(jobPostings.companyId, p.companyId) : ilike(jobPostings.companyName, p.companyName))
          .orderBy(desc(jobPostings.firstSeenAt))
          .limit(15);
        return {
          company: c
            ? {
                name: c.name,
                domain: c.domain,
                hqRegion: c.hqRegion,
                size: c.size,
                stage: c.stage,
                atsType: c.atsType,
                careersUrl: c.careersUrl,
                notes: c.notes,
              }
            : { name: p.companyName },
          otherRoles: roles,
        };
      },
    }),
  ],
  task: async (input: ResearchInput) => {
    const p = await loadPosting(input.postingId);
    return `Research this company and role.\n\n<posting>\nCompany: ${p.companyName}\nTitle: ${p.title}\nApply URL: ${p.applyUrl ?? "n/a"}\n\n${p.descriptionMd.slice(0, 12_000)}\n</posting>`;
  },
});

/** Cached brief for the posting's company (fresh within RESEARCH_TTL_DAYS), else runs A6 and stores the brief. */
export async function researchFor(postingId: string, opts: { force?: boolean; parentRunId?: string | null } = {}) {
  const p = await loadPosting(postingId);
  if (!opts.force) {
    const since = new Date(Date.now() - RESEARCH_TTL_DAYS * 86_400_000);
    const [hit] = await getDb()
      .select()
      .from(researchBriefs)
      .where(
        and(
          p.companyId
            ? or(eq(researchBriefs.companyId, p.companyId), ilike(researchBriefs.companyName, p.companyName))
            : ilike(researchBriefs.companyName, p.companyName),
          gte(researchBriefs.createdAt, since),
        ),
      )
      .orderBy(desc(researchBriefs.createdAt))
      .limit(1);
    if (hit) return { cached: true, briefId: hit.id, brief: hit.brief as ResearchBrief, status: "succeeded" as const };
  }
  const res = await runAgent(
    researcherAgent,
    { postingId },
    { entityRef: { kind: "posting", id: postingId }, parentRunId: opts.parentRunId ?? null },
  );
  if (res.status !== "succeeded" || !res.output)
    return {
      cached: false,
      briefId: null,
      brief: null,
      status: res.status,
      error: res.error,
      retryable: res.retryable,
    };
  const [row] = await getDb()
    .insert(researchBriefs)
    .values({
      companyId: p.companyId,
      companyName: p.companyName,
      postingId,
      brief: res.output,
      sources: res.output.sources,
      runId: res.runId,
    })
    .returning();
  return { cached: false, briefId: row!.id, brief: res.output, status: res.status };
}

registerAgent({
  name: "researcher",
  description: "A6: sourced company and role brief for tailoring and outreach (cached per company for 30 days).",
  input: ResearchInput,
  run: async (input) => {
    const r = await researchFor(input.postingId, { force: input.force });
    return {
      runId: r.briefId ?? "",
      status: r.status,
      output: r.brief,
      usage: emptyTotals(),
      costUsd: 0,
      error: (r as { error?: string }).error,
    };
  },
});
