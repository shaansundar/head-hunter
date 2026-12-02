import { env, fmtIST, startOfDayIST } from "@hh/core";
import { getPool, getSetting } from "@hh/db";

export interface CapMeter {
  label: string;
  action: string;
  used: number;
  dry: number;
  cap: number;
}

export interface Alert {
  tone: "bad" | "warn" | "info";
  text: string;
  href?: string;
  /** A tripped breaker the owner can acknowledge from here. */
  breaker?: string;
}

/** Everything Mission Control shows, from the real tables. */
export async function missionData() {
  const pool = getPool();
  const today = startOfDayIST();
  const caps = await getSetting("caps");
  const counts = new Map<string, { live: number; dry: number }>();
  for (const r of (
    await pool.query<{ action_type: string; dry_run: boolean; n: number }>(
      "select action_type, dry_run, count(*)::int as n from action_log where status = 'performed' and at >= $1 group by 1, 2",
      [today],
    )
  ).rows) {
    const c = counts.get(r.action_type) ?? { live: 0, dry: 0 };
    if (r.dry_run) c.dry += r.n;
    else c.live += r.n;
    counts.set(r.action_type, c);
  }
  const meter = (label: string, action: string, cap: number): CapMeter => ({
    label,
    action,
    used: counts.get(action)?.live ?? 0,
    dry: counts.get(action)?.dry ?? 0,
    cap,
  });
  const meters = [
    meter("Applications", "application.submit", caps.apply.daily),
    meter("LinkedIn invites", "linkedin.invite", caps.linkedin_invite.daily),
    meter("LinkedIn messages", "linkedin.message", caps.linkedin_dm.daily),
    meter("Cold emails", "email.send_cold", caps.email_cold.daily),
    meter("Follow-ups", "email.send_followup", caps.email_followup.daily),
  ];

  const spend = (
    await pool.query<{ today: number; month: number }>(
      `select coalesce(sum(cost_usd) filter (where started_at >= $1), 0)::float as today,
              coalesce(sum(cost_usd) filter (where started_at >= date_trunc('month', now())), 0)::float as month
         from agent_runs`,
      [today],
    )
  ).rows[0] ?? { today: 0, month: 0 };
  const monid =
    (
      await pool.query<{ s: number }>(
        "select coalesce(sum(cost_usd),0)::float as s from action_log where action_type = 'monid.call' and at >= date_trunc('month', now())",
      )
    ).rows[0]?.s ?? 0;

  const queues = (
    await pool.query<{ name: string; state: string; n: number }>(
      `select name, state::text as state, count(*)::int as n from pgboss.job
        where state in ('created','retry','active') or (state = 'failed' and completed_on >= now() - interval '24 hours')
        group by 1, 2 order by 1`,
    )
  ).rows;
  const byQueue = new Map<string, Record<string, number>>();
  for (const q of queues) byQueue.set(q.name, { ...(byQueue.get(q.name) ?? {}), [q.state]: q.n });

  const agents = (
    await pool.query<{ agent: string; runs: number; failed: number; running: number; last: Date | null; cost: number }>(
      `select agent, count(*)::int as runs,
              count(*) filter (where status = 'failed')::int as failed,
              count(*) filter (where status in ('running','waiting_user'))::int as running,
              max(started_at) as last, coalesce(sum(cost_usd),0)::float as cost
         from agent_runs where started_at >= now() - interval '7 days' group by 1 order by max(started_at) desc`,
    )
  ).rows;

  const funnel = (
    await pool.query<{ found: number; tier_a: number; pending: number; tasks: number }>(
      `select (select count(*) from job_postings where first_seen_at >= $1)::int as found,
              (select count(*) from matches where tier = 'A' and updated_at >= $1)::int as tier_a,
              (select count(*) from approvals where status = 'pending')::int as pending,
              (select count(*) from human_tasks where status in ('open','notified'))::int as tasks`,
      [today],
    )
  ).rows[0] ?? { found: 0, tier_a: 0, pending: 0, tasks: 0 };

  // Where agents run (ADR 005) and, on Claude Code, the plan's usage windows and any usage-limit pause.
  const provider = env().HH_LLM_PROVIDER ?? (await getSetting("llm")).provider;
  const usage = await getSetting("claude_usage");
  const pauseRow = await getSetting("llm_pause");
  const pausedUntil = pauseRow.until && new Date(pauseRow.until) > new Date() ? new Date(pauseRow.until) : null;
  const llm = { provider, usage, pausedUntil: pausedUntil?.toISOString() ?? null };

  const alerts: Alert[] = [];
  if (pausedUntil)
    alerts.push({
      tone: "warn",
      text: `Claude usage limit reached${pauseRow.reason ? ` (${pauseRow.reason.replace("_", "-")})` : ""}: model work is paused until ${fmtIST(pausedUntil)} IST and resumes on its own.`,
    });
  if (await getSetting("global_pause"))
    alerts.push({ tone: "bad", text: "Global pause is on: every outward action is blocked." });
  for (const [site, b] of Object.entries(await getSetting("breakers"))) {
    if (b.tripped)
      alerts.push({
        tone: "bad",
        text: `${site} paused by its circuit breaker: ${b.reason ?? "tripped"}${b.acknowledged ? "" : " (needs acknowledgement)"}`,
        breaker: b.acknowledged ? undefined : site,
      });
  }
  const claudeCap = caps.claude.dailyUsd;
  if (provider === "api" && spend.today >= claudeCap)
    alerts.push({
      tone: "bad",
      text: `Claude spend today $${spend.today.toFixed(2)} reached the $${claudeCap} cap; non-urgent agents are deferred.`,
    });
  else if (provider === "api" && spend.today >= claudeCap * caps.claude.warnRatio)
    alerts.push({
      tone: "warn",
      text: `Claude spend today $${spend.today.toFixed(2)} is over ${Math.round(caps.claude.warnRatio * 100)}% of the cap.`,
    });
  if (monid >= caps.monid.monthlyUsd * 0.8)
    alerts.push({ tone: "warn", text: `Monid spend this month $${monid.toFixed(2)} of $${caps.monid.monthlyUsd}.` });
  const failing = (
    await pool.query<{ type: string; key: string; status: string }>(
      "select type, key, coalesce(health->>'status','ok') as status from sources where enabled and health->>'status' in ('failing','paused')",
    )
  ).rows;
  for (const f of failing)
    alerts.push({ tone: "warn", text: `Source ${f.type}:${f.key} is ${f.status}.`, href: "/settings" });
  const failed24 =
    (
      await pool.query<{ n: number }>(
        "select count(*)::int as n from agent_runs where status = 'failed' and started_at >= now() - interval '24 hours'",
      )
    ).rows[0]?.n ?? 0;
  if (failed24)
    alerts.push({
      tone: "warn",
      text: `${failed24} agent run(s) failed in the last 24 hours.`,
      href: "/runs?status=failed",
    });
  for (const n of (
    await pool.query<{ title: string }>(
      "select title from notifications where channel = 'dashboard' and priority = 'high' and read_at is null order by created_at desc limit 5",
    )
  ).rows) {
    alerts.push({ tone: "info", text: n.title, href: "/inbox" });
  }

  const recent = (
    await pool.query<{
      id: string;
      action_type: string;
      status: string;
      dry_run: boolean;
      at: Date;
      target: { kind?: string; id?: string } | null;
      detail: string | null;
    }>(
      "select id, action_type, status, dry_run, at, target_ref as target, coalesce(blocked_reason, error) as detail from action_log order by at desc limit 12",
    )
  ).rows;

  return {
    meters,
    spend: { ...spend, cap: claudeCap, monid, monidCap: caps.monid.monthlyUsd },
    llm,
    byQueue,
    agents,
    funnel,
    alerts,
    recent,
  };
}
