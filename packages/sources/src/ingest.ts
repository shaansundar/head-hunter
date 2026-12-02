import { type PostingState, postingMachine } from "@hh/core";
import { and, companies, eq, getDb, jobPostings, jobSightings, lt, publish, sql } from "@hh/db";
import { fingerprint, type NormalizedPosting, normalizeRaw } from "./normalize/index";
import type { RawPosting } from "./types";

export type Company = typeof companies.$inferSelect;
export type Posting = typeof jobPostings.$inferSelect;

/** Upserts a company by domain, then normalized name or alias. */
export async function upsertCompany(args: {
  name: string;
  nameNorm: string;
  domain?: string | null;
  atsType?: string | null;
  atsSlug?: string | null;
}): Promise<Company> {
  const db = getDb();
  if (args.domain) {
    const [byDomain] = await db.select().from(companies).where(eq(companies.domain, args.domain)).limit(1);
    if (byDomain) return byDomain;
  }
  const [byName] = await db
    .select()
    .from(companies)
    .where(sql`${companies.nameNorm} = ${args.nameNorm} or ${args.nameNorm} = any(${companies.aliases})`)
    .limit(1);
  if (byName) {
    if ((!byName.atsType && args.atsType) || (!byName.domain && args.domain)) {
      const [u] = await db
        .update(companies)
        .set({
          atsType: byName.atsType ?? args.atsType ?? null,
          atsSlug: byName.atsSlug ?? args.atsSlug ?? null,
          domain: byName.domain ?? args.domain ?? null,
        })
        .where(eq(companies.id, byName.id))
        .returning();
      return u!;
    }
    return byName;
  }
  const [row] = await db
    .insert(companies)
    .values({
      name: args.name,
      nameNorm: args.nameNorm || args.name.toLowerCase(),
      domain: args.domain ?? null,
      atsType: args.atsType ?? null,
      atsSlug: args.atsSlug ?? null,
    })
    .onConflictDoUpdate({ target: companies.nameNorm, set: { updatedAt: new Date() } })
    .returning();
  return row!;
}

export interface IngestResult {
  postingId: string;
  created: boolean;
  merged: boolean;
  reopened: boolean;
}

/**
 * Normalizes, fingerprints and upserts one raw posting with its sighting. Sightings from several sources merge
 * into one posting; the ATS-native sighting wins for apply URL, description and ATS ids. A fingerprint seen again
 * after a posting closed more than 45 days ago starts fresh (near-duplicate repost window).
 */
export async function ingestRaw(
  raw: RawPosting,
  source: { id: string; type: string },
  now = new Date(),
): Promise<IngestResult> {
  const n: NormalizedPosting = normalizeRaw(raw);
  const company = await upsertCompany({
    name: n.company,
    nameNorm: n.companyNorm,
    domain: n.companyDomain,
    atsType: n.atsType,
    atsSlug: raw.atsSlug ?? null,
  });
  const fp = fingerprint(n, company.id);
  const db = getDb();
  const [existing] = await db.select().from(jobPostings).where(eq(jobPostings.fingerprint, fp)).limit(1);
  let postingId: string;
  let created = false;
  let merged = false;
  let reopened = false;
  const atsNative = !!n.atsType;
  if (!existing) {
    const [row] = await db
      .insert(jobPostings)
      .values({
        companyId: company.id,
        companyName: n.company,
        title: n.title,
        titleNorm: n.titleNorm,
        locations: n.locations,
        workplace: n.workplace,
        remoteScope: n.remoteScope as unknown as Record<string, unknown> | null,
        descriptionMd: n.descriptionMd,
        salary: n.salary,
        seniority: n.seniority,
        employmentType: n.employmentType,
        postedAt: n.postedAt,
        applyUrl: n.applyUrl,
        atsType: n.atsType,
        atsJobId: n.atsJobId,
        fingerprint: fp,
        status: "discovered",
        firstSeenAt: now,
        lastSeenAt: now,
      })
      .onConflictDoNothing({ target: jobPostings.fingerprint })
      .returning();
    if (row) {
      postingId = row.id;
      created = true;
    } else {
      const [again] = await db.select().from(jobPostings).where(eq(jobPostings.fingerprint, fp)).limit(1);
      postingId = again!.id;
      merged = true;
    }
  } else {
    postingId = existing.id;
    merged = true;
    const stale =
      existing.status === "closed" &&
      existing.closedAt &&
      now.getTime() - existing.closedAt.getTime() > 45 * 86_400_000;
    const patch: Partial<typeof jobPostings.$inferInsert> = { lastSeenAt: now };
    if (stale) {
      Object.assign(patch, { status: "discovered", closedAt: null, firstSeenAt: now, postedAt: n.postedAt });
      reopened = true;
    } else if (existing.status === "closed") {
      Object.assign(patch, { status: "discovered", closedAt: null });
      reopened = true;
    }
    if (atsNative && !existing.atsType) {
      Object.assign(patch, {
        atsType: n.atsType,
        atsJobId: n.atsJobId,
        applyUrl: n.applyUrl,
        descriptionMd: n.descriptionMd || existing.descriptionMd,
      });
    } else if (!existing.descriptionMd && n.descriptionMd) {
      patch.descriptionMd = n.descriptionMd;
    }
    if (!existing.salary && n.salary) patch.salary = n.salary;
    await db.update(jobPostings).set(patch).where(eq(jobPostings.id, existing.id));
  }
  await db
    .insert(jobSightings)
    .values({
      postingId,
      sourceId: source.id,
      sourceType: source.type,
      externalId: raw.externalId,
      url: raw.url,
      raw: raw.raw as object,
      seenAt: now,
    })
    .onConflictDoUpdate({
      target: [jobSightings.sourceId, jobSightings.externalId],
      set: { seenAt: now, postingId, raw: raw.raw as object },
    });
  return { postingId, created, merged, reopened };
}

/**
 * After a complete ATS sweep, postings whose only sightings come from that source and were not seen in this
 * sweep are closed (the company took them down).
 */
export async function closeMissing(sourceId: string, sweepStartedAt: Date): Promise<number> {
  const rows = await getDb().execute<{ id: string }>(sql`
    update job_postings p set status = 'closed', closed_at = now()
     where p.status <> 'closed'
       and exists (select 1 from job_sightings s where s.posting_id = p.id and s.source_id = ${sourceId} and s.seen_at < ${sweepStartedAt})
       and not exists (select 1 from job_sightings s2 where s2.posting_id = p.id and (s2.source_id <> ${sourceId} or s2.seen_at >= ${sweepStartedAt}))
    returning p.id`);
  const n = rows.rows.length;
  if (n) await publish({ type: "postings.closed", count: n });
  return n;
}

export async function transitionPosting(id: string, to: PostingState): Promise<void> {
  const [p] = await getDb()
    .select({ status: jobPostings.status })
    .from(jobPostings)
    .where(eq(jobPostings.id, id))
    .limit(1);
  if (!p || p.status === to) return;
  if (!postingMachine.can(p.status as PostingState, to)) return;
  await getDb().update(jobPostings).set({ status: to }).where(eq(jobPostings.id, id));
}

/** Postings not seen for 30 days from boards are closed too (boards keep no complete list). */
export async function closeStaleBoardPostings(now = new Date()): Promise<number> {
  const res = await getDb()
    .update(jobPostings)
    .set({ status: "closed", closedAt: now })
    .where(
      and(
        lt(jobPostings.lastSeenAt, new Date(now.getTime() - 30 * 86_400_000)),
        sql`${jobPostings.status} <> 'closed'`,
      ),
    )
    .returning({ id: jobPostings.id });
  return res.length;
}
