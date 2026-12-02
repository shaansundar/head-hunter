import { companies, enqueue, eq, getDb, publish, sql } from "@hh/db";
import { normalizeCompany, politeFetch, resolveAts, syncSources } from "@hh/sources";
import { z } from "zod";

export const runtime = "nodejs";

const Body = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("add"),
    name: z.string().min(1),
    domain: z.string().optional(),
    careersUrl: z.string().optional(),
  }),
  z.object({
    action: z.literal("update"),
    id: z.string(),
    watch: z.boolean().optional(),
    blocklisted: z.boolean().optional(),
    priority: z.number().int().min(0).max(5).optional(),
  }),
  z.object({ action: z.literal("resolve"), id: z.string() }),
  z.object({ action: z.literal("sweep"), id: z.string() }),
]);

/** Company registry actions. ATS resolution reads public pages and APIs (no side effects). */
export async function POST(req: Request) {
  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return new Response(parsed.error.message, { status: 400 });
  const a = parsed.data;
  const db = getDb();
  if (a.action === "add") {
    const domain =
      a.domain
        ?.replace(/^https?:\/\//, "")
        .replace(/^www\./, "")
        .replace(/\/.*$/, "")
        .toLowerCase() || null;
    const ats = await resolveAts(
      { name: a.name, domain, careersUrl: a.careersUrl },
      politeFetch({ timeoutMs: 10_000, retries: 0 }),
    );
    const [row] = await db
      .insert(companies)
      .values({
        name: a.name,
        nameNorm: normalizeCompany(a.name) || a.name.toLowerCase(),
        domain,
        careersUrl: a.careersUrl ?? null,
        watch: true,
        priority: 3,
        atsType: ats?.atsType ?? null,
        atsSlug: ats?.atsSlug ?? null,
        atsResolvedAt: ats ? new Date() : null,
      })
      .onConflictDoUpdate({
        target: companies.nameNorm,
        set: {
          watch: true,
          atsType: ats?.atsType ?? sql`${companies.atsType}`,
          atsSlug: ats?.atsSlug ?? sql`${companies.atsSlug}`,
        },
      })
      .returning();
    await syncSources();
    await publish({ type: "company.changed", id: row!.id });
    return Response.json({ ok: true, id: row!.id, ats });
  }
  const [c] = await db.select().from(companies).where(eq(companies.id, a.id)).limit(1);
  if (!c) return new Response("company not found", { status: 404 });
  if (a.action === "update") {
    await db
      .update(companies)
      .set({
        ...(a.watch !== undefined ? { watch: a.watch } : {}),
        ...(a.blocklisted !== undefined ? { blocklisted: a.blocklisted } : {}),
        ...(a.priority !== undefined ? { priority: a.priority } : {}),
      })
      .where(eq(companies.id, a.id));
    await syncSources();
    if (a.blocklisted) await enqueue("job.filter", { all: true });
  } else if (a.action === "resolve") {
    const ats = await resolveAts(
      { name: c.name, domain: c.domain, careersUrl: c.careersUrl },
      politeFetch({ timeoutMs: 10_000, retries: 0 }),
    );
    await db
      .update(companies)
      .set({ atsType: ats?.atsType ?? null, atsSlug: ats?.atsSlug ?? null, atsResolvedAt: new Date() })
      .where(eq(companies.id, a.id));
    await syncSources();
    await publish({ type: "company.changed", id: a.id });
    return Response.json({ ok: true, ats });
  } else {
    const { sources } = await import("@hh/db");
    const { and } = await import("@hh/db");
    if (!c.atsType || !c.atsSlug) return new Response("no ATS resolved", { status: 409 });
    await syncSources();
    const [s] = await db
      .select()
      .from(sources)
      .where(and(eq(sources.type, c.atsType), eq(sources.key, c.atsSlug)))
      .limit(1);
    if (s) await enqueue("source.sweep", { sourceId: s.id }, { singletonKey: `sweep:${s.id}` });
  }
  await publish({ type: "company.changed", id: a.id });
  return Response.json({ ok: true });
}
