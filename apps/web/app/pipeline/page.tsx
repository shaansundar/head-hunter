import { getDb, getPool, tracks } from "@hh/db";
import Link from "next/link";
import { AutoRefresh } from "@/components/live";
import { Kanban } from "@/components/pipeline/kanban";
import { VerdictButtons } from "@/components/pipeline/verdict";
import { StatusBadge } from "@/components/status-badge";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Empty, PageHeader, Stat } from "@/components/ui/page";
import { Table, Td, Th, Tr } from "@/components/ui/table";
import { pipelineCards } from "@/lib/pipeline";
import { cn } from "@/lib/utils";

export const dynamic = "force-dynamic";

export default async function PipelinePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const sp = await searchParams;
  const view = sp.view === "table" ? "table" : "kanban";
  const [cards, trackRows, counts, agreement] = await Promise.all([
    pipelineCards({ track: sp.track, tier: sp.tier, source: sp.source, region: sp.region, method: sp.method, q: sp.q }),
    getDb().select({ id: tracks.id, title: tracks.title }).from(tracks),
    getPool().query<{ postings: number; eligible: number; filtered: number; sources: number }>(
      `select (select count(*) from job_postings)::int as postings,
              (select count(*) from job_postings where status in ('eligible','scored','shortlisted'))::int as eligible,
              (select count(*) from job_postings where status = 'filtered_out')::int as filtered,
              (select count(distinct source_type) from job_sightings)::int as sources`,
    ),
    getPool().query<{ labelled: number; agree: number }>(
      `select count(*)::int as labelled, count(*) filter (where (tier = 'C') = (user_verdict = 'skip'))::int as agree
         from matches where user_verdict is not null and tier is not null`,
    ),
  ]);
  const c = counts.rows[0]!;
  const ag = agreement.rows[0]!;
  const qs = (patch: Record<string, string | undefined>) => {
    const p = new URLSearchParams(Object.entries({ ...sp, ...patch }).filter(([, v]) => v) as [string, string][]);
    return `/pipeline?${p.toString()}`;
  };
  const chip = (key: string, value: string | undefined, label: string) => (
    <Link
      key={`${key}:${label}`}
      href={qs({ [key]: sp[key] === value ? undefined : value })}
      className={cn(
        "rounded px-1.5 py-0.5",
        sp[key] === value ? "bg-zinc-900 text-white" : "text-zinc-600 hover:bg-zinc-100",
      )}
    >
      {label}
    </Link>
  );
  return (
    <div>
      <AutoRefresh types={["match.scored", "matches.created", "match.verdict", "source.swept", "timeline"]} />
      <PageHeader
        title="Pipeline"
        description="Every posting that passed the hard filters, scored per track. Drag a card to Approved or Skipped to label it."
        actions={
          <div className="flex gap-1 text-sm">
            <Link
              href={qs({ view: undefined })}
              className={cn("rounded px-2 py-1", view === "kanban" && "bg-zinc-900 text-white")}
            >
              Kanban
            </Link>
            <Link
              href={qs({ view: "table" })}
              className={cn("rounded px-2 py-1", view === "table" && "bg-zinc-900 text-white")}
            >
              Table
            </Link>
          </div>
        }
      />
      <Card className="mb-3">
        <CardContent className="grid grid-cols-5 gap-4">
          <Stat label="Postings" value={c.postings} />
          <Stat label="Eligible" value={c.eligible} />
          <Stat label="Filtered out" value={c.filtered} />
          <Stat label="Sources with data" value={c.sources} />
          <Stat
            label="Scorer agreement"
            value={ag.labelled ? `${Math.round((ag.agree / ag.labelled) * 100)}%` : "—"}
            sub={`${ag.labelled} labelled (target 50)`}
          />
        </CardContent>
      </Card>
      <div className="mb-3 flex flex-wrap items-center gap-1 text-xs">
        <span className="mr-1 text-zinc-400">Track</span>
        {trackRows.map((t) => chip("track", t.id, t.title))}
        <span className="mx-2 text-zinc-300">|</span>
        <span className="mr-1 text-zinc-400">Tier</span>
        {["A", "B", "C"].map((t) => chip("tier", t, t))}
        <span className="mx-2 text-zinc-300">|</span>
        <span className="mr-1 text-zinc-400">Region</span>
        {["India", "Remote", "Europe", "UK", "Middle East", "SEA"].map((r) => chip("region", r, r))}
        <span className="mx-2 text-zinc-300">|</span>
        <span className="mr-1 text-zinc-400">Source</span>
        {["greenhouse", "lever", "ashby", "workday", "linkedin_guest", "remoteok", "remotive", "himalayas", "hn"].map(
          (s) => chip("source", s, s),
        )}
      </div>
      {cards.length === 0 ? (
        <Empty>No matches yet. Approve a track, then let the sources sweep (or run one from Companies).</Empty>
      ) : view === "kanban" ? (
        <Kanban cards={cards} />
      ) : (
        <Card>
          <Table>
            <thead>
              <tr>
                <Th>Role</Th>
                <Th>Company</Th>
                <Th>Track</Th>
                <Th>Score</Th>
                <Th>Where</Th>
                <Th>Sources</Th>
                <Th>Stage</Th>
                <Th>Verdict</Th>
              </tr>
            </thead>
            <tbody>
              {cards.map((r) => (
                <Tr key={r.matchId}>
                  <Td>
                    <Link href={`/jobs/${r.postingId}`} className="font-medium hover:underline">
                      {r.title}
                    </Link>
                  </Td>
                  <Td>{r.company}</Td>
                  <Td className="text-xs">{r.track}</Td>
                  <Td>
                    {r.score !== null ? (
                      <Badge tone={r.tier === "A" ? "good" : r.tier === "B" ? "info" : "neutral"}>
                        {r.score} · {r.tier}
                      </Badge>
                    ) : (
                      "—"
                    )}
                  </Td>
                  <Td className="text-xs">
                    {r.workplace} · {r.location}
                  </Td>
                  <Td className="text-xs text-zinc-500">{r.sources.join(", ")}</Td>
                  <Td>
                    <StatusBadge status={r.appStatus ?? r.lane} />
                  </Td>
                  <Td>
                    <VerdictButtons matchId={r.matchId} verdict={r.verdict} compact />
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
