import { TrackSearch } from "@hh/core";
import {
  companies,
  costPerApplication,
  createApproval,
  enqueue,
  eq,
  funnelBySource,
  funnelByTrack,
  getApplication,
  getDb,
  getPool,
  getSetting,
  notify,
  outreachStats,
  recordEvent,
  setSetting,
  settings,
  sources,
  tracks,
} from "@hh/db";
import { defineAgent, runAgent, tool } from "@hh/llm";
import { z } from "zod";
import { onApprovalDecided } from "./approvals";
import { demoteOnIncidents, proposeGraduations } from "./autopilot";
import { prompt } from "./prompts";
import { registerAgent } from "./registry";

export const SupervisorAction = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("adjust_track_keywords"),
    trackId: z.string(),
    add: z.array(z.string()),
    remove: z.array(z.string()),
    reason: z.string(),
  }),
  z.object({ kind: z.literal("pause_source"), sourceId: z.string(), reason: z.string() }),
  z.object({ kind: z.literal("resume_source"), sourceId: z.string(), reason: z.string() }),
  z.object({ kind: z.literal("requeue_stuck"), applicationId: z.string(), reason: z.string() }),
  z.object({ kind: z.literal("rebalance_thresholds"), tierA: z.number(), tierB: z.number(), reason: z.string() }),
  z.object({
    kind: z.literal("propose"),
    action: z.enum([
      "pause_track",
      "retire_track",
      "create_track",
      "change_cap",
      "set_channel_mode",
      "blocklist_company",
      "change_template",
    ]),
    params: z.record(z.string(), z.unknown()),
    reason: z.string(),
  }),
]);
export type SupervisorAction = z.infer<typeof SupervisorAction>;

export const DailyPlan = z.object({
  brief: z.string(),
  priorities: z.array(z.string()),
  actions: z.array(SupervisorAction),
});
export type DailyPlan = z.infer<typeof DailyPlan>;

/** §6.7 limits, enforced in code whatever the model asks for. */
export const LIMITS = {
  thresholdStep: 5,
  keywordChangesPerTrack: 3,
  tierARange: [60, 90] as const,
  tierBRange: [45, 80] as const,
  stuckHours: 6,
};

async function metrics() {
  const [byTrack, bySource, outreach, cost] = await Promise.all([
    funnelByTrack(),
    funnelBySource(),
    outreachStats(),
    costPerApplication(),
  ]);
  const spend =
    (
      await getPool().query<{ today: number }>(
        "select coalesce(sum(cost_usd),0)::float as today from agent_runs where started_at >= date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata'",
      )
    ).rows[0]?.today ?? 0;
  return {
    byTrack,
    bySource,
    outreach: outreach.byChannel,
    costPerApplication: cost.perApplication,
    claudeToday: spend,
  };
}

async function stuck() {
  const { rows } = await getPool().query(
    `select a.id, a.status, p.company_name, p.title, round(extract(epoch from now() - a.updated_at) / 3600) as hours
       from applications a join job_postings p on p.id = a.posting_id
      where a.status in ('packaging','queued','in_progress') and a.updated_at < now() - ($1 || ' hours')::interval
      order by a.updated_at limit 20`,
    [String(LIMITS.stuckHours)],
  );
  const failing = (
    await getPool().query(
      "select id, type, key, health from sources where health->>'status' in ('failing','paused') limit 20",
    )
  ).rows;
  const failedJobs = (
    await getPool().query(
      "select name, count(*)::int as n from pgboss.job where state = 'failed' and completed_on > now() - interval '1 day' group by 1",
    )
  ).rows;
  return { stuckApplications: rows, failingSources: failing, failedJobs };
}

export const supervisorAgent = defineAgent({
  name: "supervisor",
  prompt: prompt("supervisor"),
  output: DailyPlan,
  limits: { maxIterations: 12, maxCostUsd: 1 },
  maxTokens: 12_000,
  tools: () => [
    tool({
      name: "metrics",
      description: "Funnels by track and source, outreach per channel, cost per application, Claude spend today.",
      input: z.object({}),
      run: () => metrics(),
    }),
    tool({
      name: "list_stuck",
      description: "Applications stuck for more than 6 hours, failing sources, failed jobs in the last day.",
      input: z.object({}),
      run: () => stuck(),
    }),
    tool({
      name: "list_pending",
      description: "Approvals and human tasks waiting for the owner, with their age.",
      input: z.object({}),
      run: async () =>
        (
          await getPool().query(
            "select kind, title, round(extract(epoch from now() - created_at) / 3600) as hours from approvals where status = 'pending' union all select kind, left(prompt, 80), round(extract(epoch from now() - created_at) / 3600) from human_tasks where status in ('open','notified') order by hours desc limit 30",
          )
        ).rows,
    }),
    tool({
      name: "budgets",
      description:
        "Caps, today's usage per action type, and spend (Claude today vs cap, Monid this month vs cap). Also the current scoring thresholds and active tracks.",
      input: z.object({}),
      run: async () => ({
        caps: await getSetting("caps"),
        scoring: await getSetting("scoring"),
        usage: (
          await getPool().query(
            "select action_type, count(*)::int as n from action_log where status = 'performed' and not dry_run and at >= now() - interval '1 day' group by 1",
          )
        ).rows,
        monidMonth:
          (
            await getPool().query(
              "select coalesce(sum(cost_usd),0)::float as s from action_log where action_type = 'monid.call' and at >= date_trunc('month', now())",
            )
          ).rows[0]?.s ?? 0,
        tracks: await getDb()
          .select({ id: tracks.id, title: tracks.title, status: tracks.status, search: tracks.search })
          .from(tracks),
      }),
    }),
  ],
  task: async () => "Write today's plan. Look at metrics, list_stuck, list_pending and budgets first.",
});

/** Applies one action within the §6.7 limits; anything outside them becomes an approval. Returns what happened. */
export async function applySupervisorAction(a: SupervisorAction): Promise<string> {
  switch (a.kind) {
    case "adjust_track_keywords": {
      const [t] = await getDb().select().from(tracks).where(eq(tracks.id, a.trackId)).limit(1);
      if (t?.status !== "active") return `skipped: track ${a.trackId} is not active`;
      const add = a.add.slice(0, LIMITS.keywordChangesPerTrack);
      const remove = a.remove.slice(0, Math.max(0, LIMITS.keywordChangesPerTrack - add.length));
      const search = TrackSearch.parse(t.search);
      const keywords = [
        ...new Set([
          ...search.keywords.filter((k) => !remove.some((r) => r.toLowerCase() === k.toLowerCase())),
          ...add,
        ]),
      ];
      await getDb()
        .update(tracks)
        .set({ search: { ...search, keywords } })
        .where(eq(tracks.id, t.id));
      await recordEvent({
        entity: { kind: "track", id: t.id },
        type: "supervisor_tuned",
        data: { add, remove, reason: a.reason },
      });
      return `track ${t.title}: +${add.join(", ") || "-"} / -${remove.join(", ") || "-"}`;
    }
    case "pause_source":
    case "resume_source": {
      const enabled = a.kind === "resume_source";
      const [s] = await getDb().update(sources).set({ enabled }).where(eq(sources.id, a.sourceId)).returning();
      if (!s) return "skipped: no such source";
      await recordEvent({
        entity: { kind: "source", id: s.id },
        type: enabled ? "supervisor_resumed" : "supervisor_paused",
        data: { reason: a.reason },
      });
      return `source ${s.type}:${s.key} ${enabled ? "resumed" : "paused"}`;
    }
    case "requeue_stuck": {
      const app = await getApplication(a.applicationId);
      if (!app) return "skipped: no such application";
      const age = (Date.now() - app.updatedAt.getTime()) / 3600_000;
      if (age < LIMITS.stuckHours) return `skipped: only ${age.toFixed(1)} h old`;
      if (app.status === "packaging" && app.matchId)
        await enqueue("package.build", { matchId: app.matchId }, { singletonKey: `pkg:${app.postingId}` });
      else if (["queued", "in_progress", "approved"].includes(app.status))
        await enqueue("browser", { task: "apply", applicationId: app.id }, { singletonKey: `apply:${app.id}` });
      else return `skipped: ${app.status} is not stuck`;
      return `requeued ${app.status} application ${app.id}`;
    }
    case "rebalance_thresholds": {
      const cur = await getSetting("scoring");
      const clamp = (v: number, base: number, [lo, hi]: readonly [number, number]) =>
        Math.min(hi, Math.max(lo, Math.min(base + LIMITS.thresholdStep, Math.max(base - LIMITS.thresholdStep, v))));
      const next = {
        tierA: clamp(a.tierA, cur.tierA, LIMITS.tierARange),
        tierB: clamp(a.tierB, cur.tierB, LIMITS.tierBRange),
      };
      if (next.tierB >= next.tierA) return "skipped: tier B must stay below tier A";
      await setSetting("scoring", next);
      return `thresholds A ${cur.tierA}→${next.tierA}, B ${cur.tierB}→${next.tierB}`;
    }
    case "propose": {
      await createApproval({
        kind: "supervisor",
        title: `Supervisor proposes: ${a.action.replace(/_/g, " ")}`,
        entityRef: { kind: "supervisor", id: a.action },
        payload: { action: a.action, params: a.params, reason: a.reason, summary: a.reason },
        expiresInHours: 72,
      });
      return `proposed ${a.action}`;
    }
    default:
      return "skipped";
  }
}

/** `supervisor.daily` (07:30 IST): plan, self-tune within limits, propose the rest, graduate/demote autopilot. */
export async function runSupervisor() {
  const demoted = await demoteOnIncidents();
  const res = await runAgent(
    supervisorAgent,
    {},
    { entityRef: { kind: "supervisor", id: new Date().toISOString().slice(0, 10) } },
  );
  const applied: string[] = [];
  if (res.status === "succeeded" && res.output) {
    for (const a of res.output.actions) applied.push(`${a.kind}: ${await applySupervisorAction(a)}`);
  }
  const graduations = await proposeGraduations();
  const brief = res.output?.brief ?? null;
  const value = {
    brief,
    priorities: res.output?.priorities ?? [],
    applied,
    graduations,
    demoted,
    at: new Date().toISOString(),
    runId: res.runId,
  };
  await getDb()
    .insert(settings)
    .values({ key: "supervisor.plan", value })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date() } });
  if (applied.length || demoted.length)
    await notify({
      kind: "info",
      title: "Supervisor adjustments",
      body: [...applied, ...demoted.map((d) => `autopilot off: ${d}`)].join("\n"),
      priority: "low",
    });
  return { ...res, applied, graduations, demoted };
}

/** Owner-approved supervisor proposals. */
export async function applyProposal(action: string, params: Record<string, unknown>): Promise<string> {
  switch (action) {
    case "pause_track":
    case "retire_track": {
      const id = String(params.trackId);
      await getDb()
        .update(tracks)
        .set({ status: action === "pause_track" ? "paused" : "retired" })
        .where(eq(tracks.id, id));
      return `${action} ${id}`;
    }
    case "blocklist_company": {
      await getDb()
        .update(companies)
        .set({ blocklisted: true })
        .where(eq(companies.id, String(params.companyId)));
      return `blocklisted ${params.companyId}`;
    }
    case "set_channel_mode": {
      const modes = await getSetting("channel_modes");
      await setSetting("channel_modes", { ...modes, [String(params.channel)]: String(params.mode) } as typeof modes);
      return `channel ${params.channel} → ${params.mode}`;
    }
    case "change_cap": {
      const caps = (await getSetting("caps")) as Record<string, Record<string, number>>;
      const [k, f] = String(params.cap).split(".");
      if (!k || !f || !caps[k] || typeof caps[k]![f] !== "number") return `unknown cap ${params.cap}`;
      caps[k]![f] = Number(params.value);
      await setSetting("caps", caps as never);
      return `cap ${params.cap} → ${params.value}`;
    }
    default:
      return `${action}: apply manually (not automated)`;
  }
}

onApprovalDecided("supervisor", async (a) => {
  if (a.status !== "approved") return { skipped: a.status };
  const p = a.payload as { action: string; params: Record<string, unknown> };
  return { result: await applyProposal(p.action, p.params) };
});

registerAgent({
  name: "supervisor",
  description: "A13: the daily plan, safe self-tuning within limits, and proposals for the owner.",
  input: z.object({}),
  run: () => runSupervisor(),
});
