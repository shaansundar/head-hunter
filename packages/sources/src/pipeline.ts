import {
  and,
  companies,
  eq,
  filterResults,
  getDb,
  getPool,
  getSetting,
  inArray,
  jobPostings,
  keyValueMap,
  listFacts,
  matches,
  publish,
  sources,
  sql,
  tracks,
} from "@hh/db";
import { getConnector } from "./connectors/index";
import { type FilterPosting, globalFilters, trackFilters } from "./filters";
import { curlFetch, politeFetch } from "./http";
import { closeMissing, ingestRaw, transitionPosting } from "./ingest";
import type { NormalizedPosting } from "./normalize/index";
import type { FetchLike, SourceHealth } from "./types";

type Posting = typeof jobPostings.$inferSelect;

function toFilterPosting(p: Posting): FilterPosting {
  return {
    title: p.title,
    titleNorm: p.titleNorm,
    descriptionMd: p.descriptionMd,
    workplace: p.workplace as NormalizedPosting["workplace"],
    locations: p.locations,
    remoteScope: p.remoteScope as unknown as NormalizedPosting["remoteScope"],
    salary: p.salary,
    seniority: p.seniority,
    postedAt: p.postedAt,
    firstSeenAt: p.firstSeenAt,
    closed: p.status === "closed",
  };
}

/** Candidate languages and compensation floors from facts (defaults: English only, no floors until O3 is answered). */
export async function filterContextBase() {
  const prefs = await keyValueMap("preference");
  const logistics = await keyValueMap("logistics");
  const langs = (logistics.languages ?? prefs.languages ?? ["english"]) as string[] | string;
  const list = (Array.isArray(langs) ? langs : String(langs).split(","))
    .map((l) => String(l).trim().toLowerCase())
    .filter(Boolean);
  const floorInr = Number(prefs.comp_floor_inr_ctc ?? NaN);
  const floorUsd = Number(prefs.comp_floor_remote_usd ?? NaN);
  const blocked = (await listFacts({ kinds: ["constraint"] }))
    .filter((f) => f.body.type === "blocklist_company")
    .map((f) => String(f.body.value ?? f.body.text).toLowerCase());
  return {
    policy: await getSetting("location_policy"),
    languages: list.includes("english") ? list : [...list, "english"],
    compFloorUsd: {
      india: Number.isFinite(floorInr) ? floorInr * 0.012 : null,
      remote: Number.isFinite(floorUsd) ? floorUsd : null,
    },
    blockedNames: blocked,
  };
}

/**
 * Runs the deterministic hard filters (SPEC §8.5) for postings and every active track; stores filter_results and
 * creates pending matches for postings that pass. Returns how many (posting, track) pairs are ready to score.
 */
export async function filterPostings(
  postingIds: string[],
  now = new Date(),
): Promise<{ eligible: number; filtered: number; matches: number }> {
  if (!postingIds.length) return { eligible: 0, filtered: 0, matches: 0 };
  const db = getDb();
  const base = await filterContextBase();
  const activeTracks = await db.select().from(tracks).where(eq(tracks.status, "active"));
  const posts = await db.select().from(jobPostings).where(inArray(jobPostings.id, postingIds));
  let eligible = 0;
  let filtered = 0;
  let created = 0;
  for (const p of posts) {
    const [company] = p.companyId
      ? await db.select().from(companies).where(eq(companies.id, p.companyId)).limit(1)
      : [];
    const blocked =
      !!company?.blocklisted ||
      base.blockedNames.some((b) => b && (company?.nameNorm === b || p.companyName.toLowerCase() === b));
    const apps = await getPool().query<{ n: number }>(
      `select count(*)::int as n from information_schema.tables where table_name = 'applications'`,
    );
    let recentApps = 0;
    if (apps.rows[0]?.n && p.companyId) {
      const r = await getPool().query<{ n: number }>(
        `select count(*)::int as n from applications a join job_postings jp on jp.id = a.posting_id
          where jp.company_id = $1 and a.submitted_at > now() - interval '30 days'`,
        [p.companyId],
      );
      recentApps = r.rows[0]?.n ?? 0;
    }
    const fp = toFilterPosting(p);
    const g = globalFilters(fp, { ...base, companyBlocklisted: blocked, recentApplicationsToCompany: recentApps, now });
    await db
      .insert(filterResults)
      .values({
        postingId: p.id,
        trackId: "",
        passed: g.passed,
        reasons: g.reasons,
        eligibility: g.eligibility,
        details: g.details,
      })
      .onConflictDoUpdate({
        target: [filterResults.postingId, filterResults.trackId],
        set: { passed: g.passed, reasons: g.reasons, eligibility: g.eligibility, details: g.details, updatedAt: now },
      });
    await db.update(jobPostings).set({ eligibility: g.eligibility }).where(eq(jobPostings.id, p.id));
    if (!g.passed) {
      filtered++;
      await transitionPosting(
        p.id,
        g.reasons.includes("stale") && p.status !== "closed" ? "filtered_out" : "filtered_out",
      );
      continue;
    }
    let anyTrack = false;
    for (const t of activeTracks) {
      const tf = trackFilters(fp, { exclude: t.search.exclude ?? [], seniority: t.seniority });
      await db
        .insert(filterResults)
        .values({
          postingId: p.id,
          trackId: t.id,
          passed: tf.passed,
          reasons: tf.reasons,
          eligibility: tf.eligibility,
          details: tf.details,
        })
        .onConflictDoUpdate({
          target: [filterResults.postingId, filterResults.trackId],
          set: {
            passed: tf.passed,
            reasons: tf.reasons,
            eligibility: tf.eligibility,
            details: tf.details,
            updatedAt: now,
          },
        });
      if (!tf.passed || !relevantToTrack(p, t.search)) continue;
      anyTrack = true;
      const ins = await db
        .insert(matches)
        .values({ postingId: p.id, trackId: t.id, eligibility: g.eligibility, status: "pending" })
        .onConflictDoNothing({ target: [matches.postingId, matches.trackId] })
        .returning({ id: matches.id });
      created += ins.length;
    }
    if (anyTrack || activeTracks.length === 0) {
      eligible++;
      await transitionPosting(p.id, "eligible");
    } else {
      filtered++;
      await transitionPosting(p.id, "filtered_out");
    }
  }
  if (created) await publish({ type: "matches.created", count: created });
  return { eligible, filtered, matches: created };
}

/**
 * A new or widened track (ADR 010): matches the open postings already found in the last `days` days that passed the
 * global filters and pass this track's filters and titles or keywords, so it doesn't wait for fresh sweeps. Returns
 * how many new pending matches it made.
 */
export async function matchKnownPostings(trackId: string, days = 30, now = new Date()): Promise<number> {
  const db = getDb();
  const [t] = await db.select().from(tracks).where(eq(tracks.id, trackId)).limit(1);
  if (t?.status !== "active") return 0;
  const { rows } = await getPool().query<{ id: string }>(
    `select p.id from job_postings p
       join filter_results f on f.posting_id = p.id and f.track_id = '' and f.passed
      where p.status <> 'closed' and p.first_seen_at > $1`,
    [new Date(now.getTime() - days * 86_400_000)],
  );
  if (!rows.length) return 0;
  const posts = await db
    .select()
    .from(jobPostings)
    .where(
      inArray(
        jobPostings.id,
        rows.map((r) => r.id),
      ),
    );
  let created = 0;
  for (const p of posts) {
    const tf = trackFilters(toFilterPosting(p), { exclude: t.search.exclude ?? [], seniority: t.seniority });
    await db
      .insert(filterResults)
      .values({
        postingId: p.id,
        trackId: t.id,
        passed: tf.passed,
        reasons: tf.reasons,
        eligibility: tf.eligibility,
        details: tf.details,
      })
      .onConflictDoUpdate({
        target: [filterResults.postingId, filterResults.trackId],
        set: {
          passed: tf.passed,
          reasons: tf.reasons,
          eligibility: tf.eligibility,
          details: tf.details,
          updatedAt: now,
        },
      });
    if (!tf.passed || !relevantToTrack(p, t.search)) continue;
    const ins = await db
      .insert(matches)
      .values({ postingId: p.id, trackId: t.id, eligibility: p.eligibility, status: "pending" })
      .onConflictDoNothing({ target: [matches.postingId, matches.trackId] })
      .returning({ id: matches.id });
    created += ins.length;
    // A posting no track wanted before is a candidate now.
    if (ins.length) await transitionPosting(p.id, "eligible");
  }
  if (created) await publish({ type: "matches.created", count: created });
  return created;
}

/** A posting is relevant to a track when its title matches one of the track's titles or keywords. */
export function relevantToTrack(
  p: { title: string; titleNorm: string; descriptionMd?: string },
  search: { titles: string[]; keywords: string[] },
): boolean {
  const title = `${p.title} ${p.titleNorm}`.toLowerCase();
  const words = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}+#]+/gu, " ")
      .trim()
      .split(" ")
      .filter((w) => w.length > 1);
  for (const t of search.titles) {
    const ws = words(t).filter((w) => !["senior", "sr", "lead", "staff", "junior", "remote"].includes(w));
    if (ws.length && ws.every((w) => title.includes(w))) return true;
  }
  return search.keywords.some((k) => k.trim() && title.includes(k.toLowerCase()));
}

export interface SweepResult {
  sourceId: string;
  fetched: number;
  created: number;
  merged: number;
  closed: number;
  filter: { eligible: number; filtered: number; matches: number };
  error?: string;
}

/** Sweeps one source end to end: connector → ingest → close missing (ATS) → hard filters → pending matches. */
export async function runSource(
  sourceId: string,
  opts: { fetch?: FetchLike; limit?: number; now?: Date; render?: (url: string) => Promise<string> } = {},
): Promise<SweepResult> {
  const db = getDb();
  const [src] = await db.select().from(sources).where(eq(sources.id, sourceId)).limit(1);
  if (!src) throw new Error(`source ${sourceId} not found`);
  const connector = getConnector(src.type);
  const started = opts.now ?? new Date();
  const res: SweepResult = {
    sourceId,
    fetched: 0,
    created: 0,
    merged: 0,
    closed: 0,
    filter: { eligible: 0, filtered: 0, matches: 0 },
  };
  const touched: string[] = [];
  try {
    for await (const raw of connector.sweep({
      fetch: opts.fetch ?? politeFetch(),
      curl: opts.fetch ? undefined : curlFetch(),
      key: src.key,
      config: src.config,
      limit: opts.limit,
      render: opts.render,
    })) {
      res.fetched++;
      const r = await ingestRaw(raw, { id: src.id, type: src.type }, started);
      if (r.created) res.created++;
      else res.merged++;
      if (r.created || r.reopened) touched.push(r.postingId);
    }
    if (connector.kind === "ats" && !opts.limit) res.closed = await closeMissing(src.id, started);
    res.filter = await filterPostings(touched, started);
    const health: SourceHealth = {
      status: "ok",
      consecutiveFailures: 0,
      lastError: null,
      lastSuccessAt: started.toISOString(),
      lastCount: res.fetched,
    };
    await db.update(sources).set({ health, lastRunAt: started }).where(eq(sources.id, src.id));
    if (src.type !== "linkedin_guest" && connector.kind === "ats") {
      await db
        .update(companies)
        .set({ lastSweptAt: started })
        .where(and(eq(companies.atsType, src.type), eq(companies.atsSlug, src.key)));
    }
  } catch (e) {
    res.error = (e as Error).message;
    const failures = (src.health?.consecutiveFailures ?? 0) + 1;
    const paused = failures >= 5;
    await db
      .update(sources)
      .set({
        health: {
          status: paused ? "paused" : "failing",
          consecutiveFailures: failures,
          lastError: res.error,
          lastSuccessAt: src.health?.lastSuccessAt ?? null,
          lastCount: 0,
        },
        lastRunAt: started,
        ...(paused ? { enabled: false } : {}),
      })
      .where(eq(sources.id, src.id));
    if (paused) await publish({ type: "source.paused", sourceId: src.id, sourceType: src.type, error: res.error });
  }
  await publish({
    type: "source.swept",
    sourceId: src.id,
    sourceType: src.type,
    created: res.created,
    error: res.error ?? null,
  });
  return res;
}

/** Board sources that run for every candidate (SPEC §8.2). */
export const DEFAULT_BOARD_SOURCES = ["remoteok", "remotive", "himalayas", "jobicy", "wwr", "arbeitnow", "hn"];

/** Ensures default boards, one LinkedIn guest search per active track, and one ATS source per watched company. */
export async function syncSources(): Promise<number> {
  const db = getDb();
  let n = 0;
  const add = async (type: string, key: string, config: Record<string, unknown>) => {
    const r = await db
      .insert(sources)
      .values({ type, key, config, cadenceMinutes: getConnector(type).cadenceMinutes })
      .onConflictDoUpdate({ target: [sources.type, sources.key], set: { config } })
      .returning({ id: sources.id });
    n += r.length;
  };
  for (const t of DEFAULT_BOARD_SOURCES) {
    await db
      .insert(sources)
      .values({ type: t, key: "default", config: {}, cadenceMinutes: getConnector(t).cadenceMinutes })
      .onConflictDoNothing({ target: [sources.type, sources.key] });
  }
  for (const t of await db.select().from(tracks).where(eq(tracks.status, "active"))) {
    await add("linkedin_guest", t.id, {
      keywords: t.search.titles.slice(0, 3),
      locations: ["India"],
      remote: true,
      trackId: t.id,
    });
  }
  // Logged-in job sites (Naukri, Instahyre, Cutshort) only once the owner has signed in with `hh browser:login`.
  const sessions = await getSetting("browser_sessions");
  for (const site of ["naukri", "instahyre", "cutshort"]) {
    if (sessions[site]?.status !== "ok") continue;
    for (const t of await db.select().from(tracks).where(eq(tracks.status, "active"))) {
      await add(site, t.id, { keywords: t.search.titles.slice(0, 3), trackId: t.id });
    }
  }
  // A track's own searches run only while it's active: off when it's paused or retired, back on when it resumes
  // (unless the source paused itself after repeated failures).
  await db.execute(sql`
    update ${sources} as s
       set enabled = x.want, updated_at = now()
      from (select s2.id,
                   coalesce(t.status = 'active', false) and coalesce(s2.health->>'status', '') <> 'paused' as want
              from ${sources} as s2
              left join ${tracks} as t on t.id = s2.config->>'trackId'
             where s2.config->>'trackId' is not null) as x
     where s.id = x.id and s.enabled <> x.want`);
  const watched = await db
    .select()
    .from(companies)
    .where(and(eq(companies.watch, true), eq(companies.blocklisted, false), sql`${companies.atsType} is not null`));
  for (const c of watched) await add(c.atsType!, c.atsSlug!, { companyName: c.name, companyId: c.id });
  return n;
}

/** Sources due for a sweep (enabled and past their cadence). */
export async function dueSources(now = new Date()) {
  const rows = await getDb().select().from(sources).where(eq(sources.enabled, true));
  return rows.filter((s) => !s.lastRunAt || now.getTime() - s.lastRunAt.getTime() >= s.cadenceMinutes * 60_000);
}
