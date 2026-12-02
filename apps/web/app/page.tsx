import { env } from "@hh/core";
import { getSetting } from "@hh/db";
import Link from "next/link";
import { AutoRefresh } from "@/components/live";
import { StatusBadge } from "@/components/status-badge";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page";
import { missionData } from "@/lib/mission";
import { cn, fmtAgo } from "@/lib/utils";
import { AckBreaker, KillSwitch } from "./kill-switch";

export const dynamic = "force-dynamic";

function Meter({ label, used, dry, cap }: { label: string; used: number; dry: number; cap: number }) {
  const pct = cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 0;
  return (
    <div data-testid="cap-meter">
      <div className="flex justify-between text-xs">
        <span className="text-zinc-600">{label}</span>
        <span className="tabular-nums">
          {used}/{cap}
          {dry ? <span className="text-zinc-400"> · {dry} dry</span> : null}
        </span>
      </div>
      <div className="mt-1 h-1.5 rounded bg-zinc-100">
        <div
          className={cn("h-1.5 rounded", pct >= 100 ? "bg-red-500" : pct >= 80 ? "bg-amber-500" : "bg-zinc-800")}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

function Stat({ label, value, href }: { label: string; value: string | number; href?: string }) {
  const body = (
    <div className="rounded-md border border-zinc-200 bg-white px-3 py-2">
      <div className="text-xs text-zinc-500">{label}</div>
      <div className="text-xl font-semibold tabular-nums">{value}</div>
    </div>
  );
  return href ? <Link href={href}>{body}</Link> : body;
}

export default async function MissionControl() {
  const [d, paused] = await Promise.all([missionData(), getSetting("global_pause")]);
  return (
    <div>
      <AutoRefresh
        types={[
          "pause.changed",
          "action",
          "agent_run",
          "approval.created",
          "approval.decided",
          "human_task.created",
          "notification",
        ]}
      />
      <PageHeader
        title="Mission Control"
        description="Today at a glance (IST)."
        actions={<KillSwitch paused={paused} />}
      />
      <div className="mb-4 grid grid-cols-4 gap-3">
        <Stat label="Waiting for you" value={d.funnel.pending} href="/inbox" />
        <Stat label="Tasks for you" value={d.funnel.tasks} href="/inbox" />
        <Stat label="Postings found today" value={d.funnel.found} href="/pipeline" />
        <Stat label="New tier-A today" value={d.funnel.tier_a} href="/pipeline" />
      </div>
      {d.alerts.length ? (
        <Card className="mb-4" data-testid="alerts">
          <CardHeader>
            <CardTitle>Alerts</CardTitle>
          </CardHeader>
          <CardContent className="space-y-1.5">
            {d.alerts.map((a) => (
              <div key={a.text} className="flex items-center gap-2 text-sm">
                <Badge tone={a.tone}>{a.tone === "bad" ? "action" : a.tone === "warn" ? "warning" : "new"}</Badge>
                {a.breaker ? <AckBreaker site={a.breaker} /> : null}
                {a.href ? (
                  <Link className="hover:underline" href={a.href}>
                    {a.text}
                  </Link>
                ) : (
                  <span>{a.text}</span>
                )}
              </div>
            ))}
          </CardContent>
        </Card>
      ) : null}
      <div className="grid grid-cols-3 gap-4">
        <Card>
          <CardHeader>
            <CardTitle>Daily caps</CardTitle>
            {env().HH_DRY_RUN ? <Badge tone="info">dry-run lock on</Badge> : null}
          </CardHeader>
          <CardContent className="space-y-3">
            {d.meters.map((m) => (
              <Meter key={m.action} {...m} />
            ))}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Spend</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {d.llm.provider === "claude_code" ? (
              <ClaudePlanUsage usage={d.llm.usage} pausedUntil={d.llm.pausedUntil} />
            ) : (
              <>
                <Meter label="Claude today (USD)" used={Number(d.spend.today.toFixed(2))} dry={0} cap={d.spend.cap} />
                <div className="text-xs text-zinc-500">Claude this month: ${d.spend.month.toFixed(2)}</div>
              </>
            )}
            <Meter
              label="Monid this month (USD)"
              used={Number(d.spend.monid.toFixed(2))}
              dry={0}
              cap={d.spend.monidCap}
            />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Queues</CardTitle>
          </CardHeader>
          <CardContent>
            {d.byQueue.size === 0 ? <p className="text-sm text-zinc-500">All queues idle.</p> : null}
            <table className="w-full text-xs">
              <tbody>
                {[...d.byQueue.entries()].map(([name, s]) => (
                  <tr key={name} className="border-b border-zinc-100 last:border-0">
                    <td className="py-1 font-mono">{name}</td>
                    <td className="py-1 text-right tabular-nums">
                      {s.active ? <Badge tone="info">{s.active} active</Badge> : null}{" "}
                      {s.created ? <Badge>{s.created} queued</Badge> : null}{" "}
                      {s.retry ? <Badge tone="warn">{s.retry} retry</Badge> : null}{" "}
                      {s.failed ? <Badge tone="bad">{s.failed} failed</Badge> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardContent>
        </Card>
        <Card className="col-span-2">
          <CardHeader>
            <CardTitle>Recent actions</CardTitle>
          </CardHeader>
          <CardContent>
            {d.recent.length === 0 ? <p className="text-sm text-zinc-500">No outward actions yet.</p> : null}
            <table className="w-full text-xs">
              <tbody>
                {d.recent.map((r) => (
                  <tr key={r.id} className="border-b border-zinc-100 last:border-0">
                    <td className="py-1 font-mono">{r.action_type}</td>
                    <td className="py-1">
                      <StatusBadge status={r.status} /> {r.dry_run ? <Badge tone="info">dry</Badge> : null}
                    </td>
                    <td className="max-w-64 truncate py-1 text-zinc-500">
                      {r.detail ?? `${r.target?.kind ?? ""} ${r.target?.id ?? ""}`}
                    </td>
                    <td className="py-1 text-right text-zinc-400">{fmtAgo(r.at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Agents (7 days)</CardTitle>
          </CardHeader>
          <CardContent>
            {d.agents.length === 0 ? <p className="text-sm text-zinc-500">No agent runs yet.</p> : null}
            <table className="w-full text-xs">
              <tbody>
                {d.agents.map((a) => (
                  <tr key={a.agent} className="border-b border-zinc-100 last:border-0">
                    <td className="py-1">
                      <Link className="hover:underline" href={`/runs?agent=${a.agent}`}>
                        {a.agent}
                      </Link>
                    </td>
                    <td className="py-1 tabular-nums">
                      {a.runs}
                      {a.failed ? <span className="text-red-600"> · {a.failed} failed</span> : null}
                      {a.running ? <span className="text-sky-700"> · {a.running} live</span> : null}
                    </td>
                    <td className="py-1 text-right tabular-nums">${a.cost.toFixed(2)}</td>
                    <td className="py-1 text-right text-zinc-400">{fmtAgo(a.last)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

type UsageWindow = { utilization: number | null; resetsAt: string | null } | null;

/** Claude Code provider: the plan's own usage windows instead of API dollars (ADR 005). */
function ClaudePlanUsage({
  usage,
  pausedUntil,
}: {
  usage: { fiveHour: UsageWindow; sevenDay: UsageWindow; updatedAt: string | null };
  pausedUntil: string | null;
}) {
  const row = (label: string, w: UsageWindow) => (
    <Meter label={label} used={w?.utilization == null ? 0 : Math.round(w.utilization * 100)} dry={0} cap={100} />
  );
  return (
    <div className="space-y-3" data-testid="claude-plan-usage">
      <div className="text-xs text-zinc-500">
        Agents run on Claude Code with your claude.ai plan: no per-call charge.
        {pausedUntil ? " Paused at the usage limit." : ""}
      </div>
      {row("Claude plan, 5-hour window (%)", usage.fiveHour)}
      {row("Claude plan, weekly (%)", usage.sevenDay)}
      <div className="text-xs text-zinc-500">
        {usage.updatedAt ? `as of ${fmtAgo(new Date(usage.updatedAt))}` : "no usage report yet"}
      </div>
    </div>
  );
}
