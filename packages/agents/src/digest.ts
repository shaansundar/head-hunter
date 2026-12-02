import { type ActionGateway, addDays, formatIST, startOfDayIST } from "@hh/core";
import { eq, getDb, getPool, getSetting, notify, settings } from "@hh/db";
import { type GmailApi, sendGmail } from "@hh/integrations";

export interface DigestData {
  date: string;
  applications: { company: string; title: string; status: string }[];
  newTierA: { company: string; title: string; score: number; track: string }[];
  pendingApprovals: { kind: string; title: string }[];
  replies: { category: string; from: string; subject: string }[];
  followupsDue: number;
  humanTasks: { kind: string; prompt: string }[];
  caps: { applied: number; invites: number; emails: number; claudeUsd: number; monidUsd: number };
  issues: string[];
  plan: string | null;
}

async function tableExists(name: string) {
  return !!(await getPool().query<{ t: string | null }>("select to_regclass($1)::text as t", [`public.${name}`]))
    .rows[0]?.t;
}

/** Collects the digest from the real tables (SPEC §14): yesterday's work and today's queue. */
export async function buildDigest(now = new Date()): Promise<DigestData> {
  const pool = getPool();
  const today = startOfDayIST(now);
  const since = addDays(today, -1);
  const applications = (await tableExists("applications"))
    ? (
        await pool.query(
          `select p.company_name as company, p.title, a.status from applications a join job_postings p on p.id = a.posting_id
            where a.submitted_at >= $1 or a.updated_at >= $1 order by a.updated_at desc limit 30`,
          [since],
        )
      ).rows
    : [];
  const newTierA = (
    await pool.query(
      `select p.company_name as company, p.title, round(m.score)::int as score, t.title as track
         from matches m join job_postings p on p.id = m.posting_id join tracks t on t.id = m.track_id
        where m.tier = 'A' and m.updated_at >= $1 order by m.score desc limit 15`,
      [since],
    )
  ).rows;
  const pendingApprovals = (
    await pool.query("select kind, title from approvals where status = 'pending' order by created_at limit 20")
  ).rows;
  const replies = (
    await pool.query(
      `select classification as category, "from", subject from emails
        where received_at >= $1 and classification in ('interview_invite','assessment','reply_positive','reply_neutral','reply_negative','recruiter_inbound','rejection','referral_offer')
        order by received_at desc limit 20`,
      [since],
    )
  ).rows;
  const followupsDue = (await tableExists("outreach_messages"))
    ? ((
        await pool.query<{ n: number }>(
          "select count(*)::int as n from outreach_messages where status in ('scheduled','followup_due') and scheduled_for < $1",
          [addDays(today, 2)],
        )
      ).rows[0]?.n ?? 0)
    : 0;
  const humanTasks = (
    await pool.query(
      "select kind, prompt from human_tasks where status in ('open','notified') order by created_at limit 10",
    )
  ).rows;
  const cnt = async (types: string[]) =>
    (
      await pool.query<{ n: number }>(
        "select count(*)::int as n from action_log where action_type = any($1) and status = 'performed' and not dry_run and at >= $2",
        [types, since],
      )
    ).rows[0]?.n ?? 0;
  const claude =
    (
      await pool.query<{ s: number }>(
        "select coalesce(sum(cost_usd),0)::float as s from agent_runs where started_at >= $1 and started_at < $2",
        [since, today],
      )
    ).rows[0]?.s ?? 0;
  const monid =
    (
      await pool.query<{ s: number }>(
        "select coalesce(sum(cost_usd),0)::float as s from action_log where action_type = 'monid.call' and at >= date_trunc('month', now())",
      )
    ).rows[0]?.s ?? 0;
  const issues: string[] = [];
  const failing = (
    await pool.query<{ type: string; key: string }>(
      "select type, key from sources where not enabled or health->>'status' in ('failing','paused')",
    )
  ).rows;
  if (failing.length)
    issues.push(
      `${failing.length} job source(s) failing or paused: ${failing
        .slice(0, 4)
        .map((f) => f.type)
        .join(", ")}`,
    );
  const breakers = await getSetting("breakers");
  for (const [site, b] of Object.entries(breakers))
    if (b.tripped) issues.push(`${site} is paused by its circuit breaker (${b.reason ?? "tripped"})`);
  if (await getSetting("global_pause")) issues.push("Global pause is ON: nothing is being sent.");
  const [plan] = await getDb().select().from(settings).where(eq(settings.key, "supervisor.plan")).limit(1);
  return {
    date: formatIST(now, { dateStyle: "full", timeStyle: undefined }),
    applications,
    newTierA,
    pendingApprovals,
    replies,
    followupsDue,
    humanTasks,
    caps: {
      applied: await cnt(["application.submit"]),
      invites: await cnt(["linkedin.invite"]),
      emails: await cnt(["email.send_cold", "email.send_followup"]),
      claudeUsd: claude,
      monidUsd: monid,
    },
    issues,
    plan: (plan?.value as { brief?: string } | undefined)?.brief ?? null,
  };
}

export function renderDigestText(d: DigestData, webUrl: string): string {
  const sec = (title: string, lines: string[]) => (lines.length ? [`${title}`, ...lines, ""] : []);
  return [
    `Headhunter daily digest · ${d.date}`,
    "",
    ...sec(
      `Applications (${d.applications.length})`,
      d.applications.map((a) => `- ${a.company}: ${a.title} (${a.status})`),
    ),
    ...sec(
      `New tier-A matches (${d.newTierA.length})`,
      d.newTierA.map((m) => `- ${m.company}: ${m.title} · ${m.score} · ${m.track}`),
    ),
    ...sec(
      `Waiting for you (${d.pendingApprovals.length})`,
      d.pendingApprovals.map((a) => `- [${a.kind}] ${a.title}`),
    ),
    ...sec(
      `Replies and interviews (${d.replies.length})`,
      d.replies.map((r) => `- ${r.category.replace(/_/g, " ")}: ${r.subject} (${r.from})`),
    ),
    ...sec(
      "Needs a human",
      d.humanTasks.map((t) => `- [${t.kind}] ${t.prompt.slice(0, 120)}`),
    ),
    ...sec(
      "Issues",
      d.issues.map((i) => `- ${i}`),
    ),
    `Follow-ups due in the next 2 days: ${d.followupsDue}`,
    `Yesterday: ${d.caps.applied} applications, ${d.caps.invites} LinkedIn invites, ${d.caps.emails} emails · Claude $${d.caps.claudeUsd.toFixed(2)} · Monid this month $${d.caps.monidUsd.toFixed(2)}`,
    "",
    ...(d.plan ? ["Today's plan", d.plan, ""] : []),
    `Dashboard: ${webUrl}`,
  ].join("\n");
}

/** Sends the digest by Gmail to the owner (through the gateway, `email.send_self`) and a Telegram summary. */
export async function sendDigest(args: { gateway: ActionGateway; gmail: GmailApi | null; webUrl: string; now?: Date }) {
  const d = await buildDigest(args.now);
  const text = renderDigestText(d, args.webUrl);
  const summary = `${d.newTierA.length} new tier-A, ${d.pendingApprovals.length} waiting for you, ${d.replies.length} replies, ${d.applications.length} applications.`;
  await notify({
    kind: "digest",
    title: "Daily digest",
    body: `${summary}\n\n${text.slice(0, 3000)}`,
    priority: "normal",
  });
  let emailResult: unknown = null;
  if (args.gmail) {
    const owner = (await getSetting("owner")).email ?? (await args.gmail.profile()).email;
    const key = `digest:${d.date}`;
    emailResult = await args.gateway.execute({
      type: "email.send_self",
      idempotencyKey: key,
      target: { kind: "owner", id: owner },
      meta: { recipientDomain: owner.split("@")[1] },
      perform: async () => {
        const sent = await sendGmail(args.gmail!, {
          from: "",
          to: owner,
          subject: `Headhunter digest · ${d.date}`,
          text,
        });
        return { externalId: sent.gmailId };
      },
    });
  }
  return { data: d, text, email: emailResult };
}
