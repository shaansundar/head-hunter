import { AGENT_NAMES } from "@hh/core";
import { agentRuns, and, desc, eq, getDb, gte, sql } from "@hh/db";
import Link from "next/link";
import { AutoRefresh } from "@/components/live";
import { StatusBadge } from "@/components/status-badge";
import { Card, CardContent } from "@/components/ui/card";
import { Empty, PageHeader, Stat } from "@/components/ui/page";
import { Table, Td, Th, Tr } from "@/components/ui/table";
import { fmtDate, fmtUsd } from "@/lib/utils";

export const dynamic = "force-dynamic";

const STATUSES = [
  "running",
  "suspended",
  "succeeded",
  "failed",
  "refused",
  "budget_exceeded",
  "max_iterations",
  "no_result",
];

export default async function RunsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const sp = await searchParams;
  const db = getDb();
  const where = and(
    sp.agent ? eq(agentRuns.agent, sp.agent) : undefined,
    sp.status ? eq(agentRuns.status, sp.status) : undefined,
    sp.days ? gte(agentRuns.startedAt, new Date(Date.now() - Number(sp.days) * 86_400_000)) : undefined,
  );
  const [rows, [totals]] = await Promise.all([
    db.select().from(agentRuns).where(where).orderBy(desc(agentRuns.startedAt)).limit(200),
    db
      .select({
        n: sql<number>`count(*)::int`,
        cost: sql<number>`coalesce(sum(${agentRuns.costUsd}),0)::float`,
        tin: sql<number>`coalesce(sum(${agentRuns.tokensIn}),0)::int`,
        tout: sql<number>`coalesce(sum(${agentRuns.tokensOut}),0)::int`,
        cr: sql<number>`coalesce(sum(${agentRuns.cacheRead}),0)::int`,
      })
      .from(agentRuns)
      .where(where),
  ]);
  const qs = (patch: Record<string, string | undefined>) => {
    const p = new URLSearchParams(Object.entries({ ...sp, ...patch }).filter(([, v]) => v) as [string, string][]);
    return `/runs?${p.toString()}`;
  };
  return (
    <div>
      <AutoRefresh prefix={["run."]} />
      <PageHeader title="Runs" description="Every agent run with its step trace, tokens and cost." />
      <Card className="mb-4">
        <CardContent className="grid grid-cols-5 gap-4">
          <Stat label="Runs" value={totals?.n ?? 0} />
          <Stat label="Cost" value={fmtUsd(totals?.cost, 3)} />
          <Stat label="Tokens in" value={(totals?.tin ?? 0).toLocaleString()} />
          <Stat label="Tokens out" value={(totals?.tout ?? 0).toLocaleString()} />
          <Stat label="Cache reads" value={(totals?.cr ?? 0).toLocaleString()} />
        </CardContent>
      </Card>
      <div className="mb-3 flex flex-wrap gap-1.5 text-xs">
        <Link href={qs({ agent: undefined })} className={!sp.agent ? "font-semibold" : "text-zinc-500"}>
          all agents
        </Link>
        {AGENT_NAMES.map((a) => (
          <Link key={a} href={qs({ agent: a })} className={sp.agent === a ? "font-semibold" : "text-zinc-500"}>
            {a}
          </Link>
        ))}
      </div>
      <div className="mb-3 flex flex-wrap gap-1.5 text-xs">
        <Link href={qs({ status: undefined })} className={!sp.status ? "font-semibold" : "text-zinc-500"}>
          any status
        </Link>
        {STATUSES.map((s) => (
          <Link key={s} href={qs({ status: s })} className={sp.status === s ? "font-semibold" : "text-zinc-500"}>
            {s}
          </Link>
        ))}
      </div>
      {rows.length === 0 ? (
        <Empty>
          No runs yet. Try `pnpm hh run toy --json {"{"}"question":"2+2"{"}"}`.
        </Empty>
      ) : (
        <Card>
          <Table>
            <thead>
              <tr>
                <Th>Started</Th>
                <Th>Agent</Th>
                <Th>Status</Th>
                <Th>Model · effort</Th>
                <Th className="text-right">In</Th>
                <Th className="text-right">Out</Th>
                <Th className="text-right">Cache read</Th>
                <Th className="text-right">Cost</Th>
                <Th className="text-right">Time</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <Tr key={r.id}>
                  <Td className="whitespace-nowrap text-xs text-zinc-500">
                    <Link href={`/runs/${r.id}`} className="hover:underline">
                      {fmtDate(r.startedAt)}
                    </Link>
                  </Td>
                  <Td>
                    <Link href={`/runs/${r.id}`} className="font-medium hover:underline">
                      {r.agent}
                    </Link>
                    {r.dryRun ? <span className="ml-1 text-[10px] text-sky-600">dry</span> : null}
                  </Td>
                  <Td>
                    <StatusBadge status={r.status} />
                  </Td>
                  <Td className="text-xs text-zinc-500">
                    {r.model} · {r.effort}
                  </Td>
                  <Td className="text-right tabular-nums">{r.tokensIn.toLocaleString()}</Td>
                  <Td className="text-right tabular-nums">{r.tokensOut.toLocaleString()}</Td>
                  <Td className="text-right tabular-nums">{r.cacheRead.toLocaleString()}</Td>
                  <Td className="text-right tabular-nums">{fmtUsd(r.costUsd, 4)}</Td>
                  <Td className="text-right text-xs tabular-nums text-zinc-500">
                    {r.endedAt ? `${((r.endedAt.getTime() - r.startedAt.getTime()) / 1000).toFixed(1)}s` : "…"}
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
    </div>
  );
}
