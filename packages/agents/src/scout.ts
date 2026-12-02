import { and, buildMasterProfile, companies, eq, getDb, profileToContext, sql, tracks } from "@hh/db";
import { defineAgent, runAgent, tool } from "@hh/llm";
import { normalizeCompany, politeFetch, resolveAts, syncSources } from "@hh/sources";
import { z } from "zod";
import { prompt } from "./prompts";
import { registerAgent } from "./registry";

export const ScoutInput = z.object({ trackId: z.string() });
export const ScoutResult = z.object({
  companies: z.array(
    z.object({ name: z.string(), domain: z.string().nullable(), atsType: z.string().nullable(), reason: z.string() }),
  ),
  notes: z.string(),
});

/** Adds or updates a watched company for a track (A4 `upsert_company`). */
export async function watchCompany(args: {
  trackId: string;
  name: string;
  domain?: string | null;
  hqRegion?: string | null;
  hqCountry?: string | null;
  size?: string | null;
  stage?: string | null;
  priority?: number;
  reason?: string | null;
  atsType?: string | null;
  atsSlug?: string | null;
  careersUrl?: string | null;
}) {
  const nameNorm = normalizeCompany(args.name) || args.name.toLowerCase();
  const domain =
    args.domain
      ?.toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/^www\./, "")
      .replace(/\/.*$/, "") || null;
  const [existing] = await getDb()
    .select()
    .from(companies)
    .where(
      domain
        ? sql`${companies.domain} = ${domain} or ${companies.nameNorm} = ${nameNorm}`
        : eq(companies.nameNorm, nameNorm),
    )
    .limit(1);
  const values = {
    hqRegion: args.hqRegion ?? existing?.hqRegion ?? null,
    hqCountry: args.hqCountry ?? existing?.hqCountry ?? null,
    size: args.size ?? existing?.size ?? null,
    stage: args.stage ?? existing?.stage ?? null,
    priority: Math.max(existing?.priority ?? 0, args.priority ?? 3),
    atsType: args.atsType ?? existing?.atsType ?? null,
    atsSlug: args.atsSlug ?? existing?.atsSlug ?? null,
    careersUrl: args.careersUrl ?? existing?.careersUrl ?? null,
    atsResolvedAt: args.atsType ? new Date() : (existing?.atsResolvedAt ?? null),
    notes: args.reason ?? existing?.notes ?? null,
  };
  if (existing) {
    if (existing.blocklisted) return existing;
    const trackIds = [...new Set([...existing.trackIds, args.trackId])];
    const [u] = await getDb()
      .update(companies)
      .set({ ...values, domain: existing.domain ?? domain, watch: true, trackIds })
      .where(eq(companies.id, existing.id))
      .returning();
    return u!;
  }
  const [row] = await getDb()
    .insert(companies)
    .values({ name: args.name, nameNorm, domain, watch: true, trackIds: [args.trackId], ...values })
    .returning();
  return row!;
}

export async function runScout(trackId: string) {
  const [track] = await getDb().select().from(tracks).where(eq(tracks.id, trackId)).limit(1);
  if (!track) throw new Error(`track ${trackId} not found`);
  const fetchImpl = politeFetch({ timeoutMs: 15_000, retries: 0 });
  const agent = defineAgent({
    name: "company_scout",
    prompt: prompt("company_scout"),
    output: ScoutResult,
    limits: { maxIterations: 40, maxCostUsd: 2 },
    maxTokens: 16_000,
    stream: true,
    serverTools: ["web_search", "web_fetch"],
    contextEditing: true,
    tools: () => [
      tool({
        name: "list_watchlist",
        description: "Companies already watched for this track (name, domain, ATS).",
        input: z.object({}),
        run: async () =>
          (
            await getDb()
              .select()
              .from(companies)
              .where(and(eq(companies.watch, true), sql`${trackId} = any(${companies.trackIds})`))
          ).map((c) => ({
            name: c.name,
            domain: c.domain,
            atsType: c.atsType,
            atsSlug: c.atsSlug,
            blocklisted: c.blocklisted,
          })),
      }),
      tool({
        name: "resolve_ats",
        description:
          "Find a company's ATS job board from its careers page, then by probing public ATS APIs with slug candidates.",
        input: z.object({ name: z.string(), domain: z.string().optional(), careersUrl: z.string().optional() }),
        run: async (a) =>
          (await resolveAts({ name: a.name, domain: a.domain, careersUrl: a.careersUrl }, fetchImpl)) ?? {
            atsType: null,
            note: "no ATS found",
          },
      }),
      tool({
        name: "upsert_company",
        description: "Add or update a watched company for this track.",
        input: z.object({
          name: z.string(),
          domain: z.string().optional(),
          hqRegion: z.string().optional(),
          hqCountry: z.string().optional(),
          size: z.string().optional(),
          stage: z.string().optional(),
          priority: z.number().min(1).max(5),
          reason: z.string(),
          atsType: z.string().optional(),
          atsSlug: z.string().optional(),
          careersUrl: z.string().optional(),
        }),
        run: async (a) => {
          const c = await watchCompany({ trackId, ...a });
          return { id: c.id, watched: c.watch, atsType: c.atsType, blocklisted: c.blocklisted };
        },
      }),
    ],
    context: async () => profileToContext(await buildMasterProfile()),
    task: async () =>
      `Track: ${track.title} (${track.seniority})\nSearch: ${JSON.stringify(track.search)}\nAngle: ${String((track.hypothesis as { resumeAngle?: string }).resumeAngle ?? "")}`,
  });
  const res = await runAgent(agent, { trackId }, { entityRef: { kind: "track", id: trackId } });
  await syncSources();
  return res;
}

registerAgent({
  name: "company_scout",
  description: "A4: per-track watchlist of target companies with their ATS resolved.",
  input: ScoutInput,
  run: (input) => runScout(input.trackId),
});
