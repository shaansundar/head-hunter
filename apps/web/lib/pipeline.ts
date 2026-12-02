import "server-only";
import { getPool } from "@hh/db";
import type { Card } from "@/components/pipeline/kanban";

export interface PipelineFilters {
  track?: string;
  tier?: string;
  source?: string;
  region?: string;
  method?: string;
  q?: string;
}

const APP_LANE: Record<string, string> = {
  draft: "packaging",
  packaging: "packaging",
  package_ready: "packaging",
  pending_approval: "pending_approval",
  approved: "applied",
  queued: "applied",
  in_progress: "applied",
  needs_human: "applied",
  failed: "applied",
  submitted: "applied",
  confirmed: "applied",
  responded: "interviewing",
  interviewing: "interviewing",
  offer: "interviewing",
  rejected: "closed",
  ghosted: "closed",
  withdrawn: "closed",
  rejected_by_user: "closed",
  abandoned: "closed",
};

export function laneFor(r: {
  app_status: string | null;
  verdict: string | null;
  status: string;
  tier: string | null;
  posting_status: string;
}): string {
  if (r.app_status) return APP_LANE[r.app_status] ?? "applied";
  if (r.posting_status === "closed") return "closed";
  if (r.verdict === "skip") return "skipped";
  if (r.verdict === "approve") return "approved";
  if (r.status !== "scored" || !r.tier) return "new";
  return r.tier;
}

/** Matches with their posting, track, sources and (when present) application status. */
export async function pipelineCards(f: PipelineFilters = {}): Promise<
  (Card & {
    sources: string[];
    region: string | null;
    method: string | null;
    postedAt: Date | null;
    appStatus: string | null;
  })[]
> {
  const pool = getPool();
  const hasApps = (await pool.query<{ t: string | null }>("select to_regclass('public.applications')::text as t"))
    .rows[0]?.t;
  const appJoin = hasApps ? "left join applications a on a.match_id = m.id" : "";
  const appCols = hasApps
    ? "a.status as app_status, a.method as method"
    : "null::text as app_status, null::text as method";
  const where: string[] = ["true"];
  const args: unknown[] = [];
  const add = (sql: string, v: unknown) => {
    args.push(v);
    where.push(sql.replaceAll("$?", `$${args.length}`));
  };
  if (f.track) add("m.track_id = $?", f.track);
  if (f.tier) add("m.tier = $?", f.tier);
  if (f.source)
    add("exists (select 1 from job_sightings s where s.posting_id = p.id and s.source_type = $?)", f.source);
  if (f.region) add("(p.locations->0->>'region' = $? or (p.workplace = 'remote' and $? = 'Remote'))", f.region);
  if (f.q) add("(p.title ilike $? or p.company_name ilike $?)", `%${f.q}%`);
  const { rows } = await pool.query(
    `select m.id as match_id, p.id as posting_id, p.title, p.company_name, t.title as track, m.tier, m.score, m.status, m.user_verdict as verdict,
            m.eligibility, p.workplace, p.status as posting_status, p.posted_at, p.locations, ${appCols},
            (select array_agg(distinct s.source_type) from job_sightings s where s.posting_id = p.id) as sources
       from matches m join job_postings p on p.id = m.posting_id join tracks t on t.id = m.track_id ${appJoin}
      where ${where.join(" and ")}
      order by m.score desc nulls last, p.first_seen_at desc
      limit 600`,
    args,
  );
  return rows
    .map((r) => ({
      matchId: r.match_id,
      postingId: r.posting_id,
      title: r.title,
      company: r.company_name,
      track: r.track,
      tier: r.tier,
      score: r.score === null ? null : Math.round(r.score),
      location:
        (r.locations ?? []).map((l: { raw: string }) => l.raw).join("; ") || (r.workplace === "remote" ? "Remote" : ""),
      workplace: r.workplace,
      lane: laneFor(r),
      verdict: r.verdict,
      eligibility: r.eligibility,
      sources: r.sources ?? [],
      region: r.locations?.[0]?.region ?? (r.workplace === "remote" ? "Remote" : null),
      method: r.method ?? null,
      postedAt: r.posted_at,
      appStatus: r.app_status,
    }))
    .filter((c) => !f.method || c.method === f.method);
}
