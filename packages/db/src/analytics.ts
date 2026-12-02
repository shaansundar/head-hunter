import { getPool } from "./client";

/** Analytics (SPEC §2 success metrics, §13): every number is a plain query over the raw tables. */

export const APPLIED = ["submitted", "confirmed", "responded", "interviewing", "offer", "rejected", "ghosted"] as const;
export const RESPONDED = ["responded", "interviewing", "offer", "rejected"] as const;

const q = async <T>(sql: string, args: unknown[] = []) =>
  (await getPool().query<T & Record<string, unknown>>(sql, args)).rows as T[];

export interface FunnelRow {
  key: string;
  label: string;
  matched: number;
  shortlisted: number;
  packaged: number;
  applied: number;
  responded: number;
  interviewing: number;
  offers: number;
}

/** Funnel per track: matched → shortlisted (A/B) → packaged → applied → responded → interviewing → offer. */
export async function funnelByTrack(): Promise<FunnelRow[]> {
  return q<FunnelRow>(
    `select t.id as key, t.title as label,
            count(distinct m.id)::int as matched,
            count(distinct m.id) filter (where m.tier in ('A','B') and m.eligibility <> 'ineligible')::int as shortlisted,
            count(distinct a.id)::int as packaged,
            count(distinct a.id) filter (where a.status = any($1))::int as applied,
            count(distinct a.id) filter (where a.status = any($2))::int as responded,
            count(distinct a.id) filter (where a.status in ('interviewing','offer'))::int as interviewing,
            count(distinct a.id) filter (where a.status = 'offer')::int as offers
       from tracks t
       left join matches m on m.track_id = t.id
       left join applications a on a.match_id = m.id
      group by t.id, t.title order by matched desc`,
    [APPLIED, RESPONDED],
  );
}

/** Per source type: postings sighted, eligible, tier A, applied, responded. */
export async function funnelBySource() {
  return q<{ source: string; postings: number; eligible: number; tier_a: number; applied: number; responded: number }>(
    `select s.type as source,
            count(distinct p.id)::int as postings,
            count(distinct p.id) filter (where p.eligibility = 'eligible')::int as eligible,
            count(distinct p.id) filter (where m.tier = 'A')::int as tier_a,
            count(distinct a.id) filter (where a.status = any($1))::int as applied,
            count(distinct a.id) filter (where a.status = any($2))::int as responded
       from sources s
       join job_sightings js on js.source_id = s.id
       join job_postings p on p.id = js.posting_id
       left join matches m on m.posting_id = p.id
       left join applications a on a.posting_id = p.id
      group by s.type order by postings desc`,
    [APPLIED, RESPONDED],
  );
}

/** Applications by apply method (adapter:greenhouse, agent, …) and by resume template. */
export async function funnelByMethodAndTemplate() {
  const byMethod = await q<{ method: string; applied: number; responded: number; needs_human: number }>(
    `select coalesce(method, 'unknown') as method,
            count(*) filter (where status = any($1))::int as applied,
            count(*) filter (where status = any($2))::int as responded,
            count(*) filter (where status = 'needs_human')::int as needs_human
       from applications group by 1 order by applied desc`,
    [APPLIED, RESPONDED],
  );
  const byTemplate = await q<{ template: string; applied: number; responded: number }>(
    `select c.template_name as template,
            count(*) filter (where a.status = any($1))::int as applied,
            count(*) filter (where a.status = any($2))::int as responded
       from applications a join compilations c on c.id = a.resume_compilation_id
      group by 1 order by applied desc`,
    [APPLIED, RESPONDED],
  );
  return { byMethod, byTemplate };
}

/** Outreach per channel and per message variant: sent and replied threads. */
export async function outreachStats() {
  const byChannel = await q<{ channel: string; threads: number; sent: number; replied: number }>(
    `select t.channel,
            count(distinct t.id)::int as threads,
            count(distinct t.id) filter (where exists (select 1 from outreach_messages m where m.thread_id = t.id and m.status = 'sent'))::int as sent,
            count(distinct t.id) filter (where t.status = 'replied')::int as replied
       from outreach_threads t group by 1 order by 1`,
  );
  const byVariant = await q<{ kind: string; variant: string; sent: number; replied: number }>(
    `select m.kind, coalesce(m.variant, '?') as variant,
            count(*) filter (where m.status = 'sent')::int as sent,
            count(*) filter (where m.status = 'sent' and t.status = 'replied')::int as replied
       from outreach_messages m join outreach_threads t on t.id = m.thread_id
      where m.step = 1 group by 1, 2 order by 1, 2`,
  );
  const hm = await q<{ sent: number; replied: number }>(
    `select count(distinct t.id) filter (where exists (select 1 from outreach_messages m where m.thread_id = t.id and m.status = 'sent'))::int as sent,
            count(distinct t.id) filter (where t.status = 'replied')::int as replied
       from outreach_threads t join contacts c on c.id = t.contact_id
      where t.channel = 'email' and c.role_type = 'hiring_manager'`,
  );
  return { byChannel, byVariant, hiringManagerEmail: hm[0] ?? { sent: 0, replied: 0 } };
}

/** Days from submission to the first response (reply, interview, rejection) per application. */
export async function timeToResponse() {
  const rows = await q<{ days: number }>(
    `select extract(epoch from (min(e.at) - a.submitted_at)) / 86400 as days
       from applications a join application_events e on e.application_id = a.id
      where a.submitted_at is not null and e.type in ('status:responded','status:interviewing','status:rejected','status:offer','outreach_reply')
      group by a.id, a.submitted_at`,
  );
  const days = rows.map((r) => Number(r.days)).sort((x, y) => x - y);
  const median = days.length
    ? days.length % 2
      ? days[(days.length - 1) / 2]!
      : (days[days.length / 2 - 1]! + days[days.length / 2]!) / 2
    : null;
  return { responses: days.length, medianDays: median, days };
}

/**
 * Real cost per submitted application (SPEC §16.5): Claude runs tied to the application (packaging, applying,
 * outreach) plus their match's scoring, plus Monid calls for it. The estimate is $1–3.
 */
export async function costPerApplication() {
  const rows = await q<{ id: string; claude: number; monid: number }>(
    `with apps as (select id, posting_id, match_id from applications where status = any($1)),
          threads as (select t.id, t.application_id from outreach_threads t join apps on apps.id = t.application_id)
     select apps.id,
            coalesce((select sum(r.cost_usd) from agent_runs r
                       where r.entity_ref->>'id' in (apps.id, apps.posting_id, apps.match_id)
                          or r.entity_ref->>'id' in (select th.id from threads th where th.application_id = apps.id)), 0)::float as claude,
            coalesce((select sum(l.cost_usd) from action_log l where l.action_type = 'monid.call' and l.target_ref->>'id' = apps.id and not l.dry_run), 0)::float as monid
       from apps`,
    [APPLIED],
  );
  const total = rows.reduce((s, r) => s + r.claude + r.monid, 0);
  return {
    applications: rows.length,
    claudeUsd: rows.reduce((s, r) => s + r.claude, 0),
    monidUsd: rows.reduce((s, r) => s + r.monid, 0),
    perApplication: rows.length ? total / rows.length : null,
    estimate: { low: 1, high: 3 },
    rows,
  };
}

/** Scorer agreement with the owner's verdicts, per ISO week (approve ⇔ tier A/B, skip ⇔ tier C/ineligible). */
export async function scorerAgreementTrend() {
  return q<{ week: string; verdicts: number; agree: number; pct: number }>(
    `select to_char(date_trunc('week', verdict_at at time zone 'Asia/Kolkata'), 'YYYY-MM-DD') as week,
            count(*)::int as verdicts,
            count(*) filter (where (user_verdict = 'approve') = (tier in ('A','B') and eligibility <> 'ineligible'))::int as agree,
            round(100.0 * count(*) filter (where (user_verdict = 'approve') = (tier in ('A','B') and eligibility <> 'ineligible')) / count(*))::int as pct
       from matches where user_verdict is not null and tier is not null and verdict_at is not null
      group by 1 order by 1`,
  );
}

/** Applying quality: unassisted success on deterministic adapters and confirmation evidence (SPEC §2). */
export async function applyingQuality() {
  const r = await q<{ adapter_total: number; adapter_unassisted: number; submitted: number; with_evidence: number }>(
    `select count(*) filter (where a.method like 'adapter:%' and a.status = any($1))::int as adapter_total,
            count(*) filter (where a.method like 'adapter:%' and a.status = any($1)
                               and not exists (select 1 from human_tasks h where h.entity_ref->>'id' = a.id))::int as adapter_unassisted,
            count(*) filter (where a.status = any($1))::int as submitted,
            count(*) filter (where a.status = any($1) and exists (select 1 from application_events e where e.application_id = a.id and e.type = 'submitted' and cardinality(e.artifact_ids) > 0))::int as with_evidence
       from applications a`,
    [APPLIED],
  );
  return r[0]!;
}

/** Safety counters that must stay at zero (SPEC §2). */
export async function safetyCounters() {
  const r = await q<{ duplicate_applications: number; unapproved_sends: number; linkedin_trips: number }>(
    `select (select count(*) from (select target_ref->>'id' from action_log where action_type = 'application.submit' and status = 'performed' and not dry_run group by 1 having count(*) > 1) d)::int as duplicate_applications,
            (select count(*) from action_log l where l.status = 'performed' and not l.dry_run and l.approval_id is null
               and l.action_type in ('application.submit','linkedin.invite','linkedin.message','email.send_cold','email.send_followup')
               and coalesce((l.meta->>'autopilotEligible')::boolean, false) = false)::int as unapproved_sends,
            (select count(*) from timeline_events where entity_kind = 'breaker' and type = 'tripped')::int as linkedin_trips`,
  );
  return r[0]!;
}
