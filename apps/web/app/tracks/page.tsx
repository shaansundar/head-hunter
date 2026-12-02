import type { RoleHypothesis } from "@hh/core";
import { desc, getDb, getPool, strategistBusy, tracks } from "@hh/db";
import Link from "next/link";
import { AutoRefresh } from "@/components/live";
import { StatusBadge } from "@/components/status-badge";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, PageHeader, Stat } from "@/components/ui/page";
import { fmtAgo } from "@/lib/utils";
import { ProposeButton, TrackActions } from "./client";

export const dynamic = "force-dynamic";

async function funnels(): Promise<Record<string, Record<string, number>>> {
  const { rows } = await getPool().query<{ track_id: string; matched: number; a: number; b: number }>(
    `select track_id, count(*)::int as matched, count(*) filter (where tier = 'A')::int as a, count(*) filter (where tier = 'B')::int as b
       from matches group by track_id`,
  );
  return Object.fromEntries(rows.map((r) => [r.track_id, { matched: r.matched, tierA: r.a, tierB: r.b }]));
}

function cite(text: string) {
  return text.split(/(\[f_[a-z0-9]+\])/g).map((part, i) =>
    /^\[f_[a-z0-9]+\]$/.test(part) ? (
      <span key={i} className="rounded bg-zinc-100 px-1 font-mono text-[10px] text-zinc-500">
        {part.slice(1, -1)}
      </span>
    ) : (
      part
    ),
  );
}

export default async function TracksPage() {
  const rows = await getDb().select().from(tracks).orderBy(desc(tracks.createdAt));
  const f = await funnels();
  const busy = await strategistBusy();
  const hasTracks = rows.some((t) => t.status === "proposed" || t.status === "active" || t.status === "paused");
  const groups = ["proposed", "active", "paused", "retired", "rejected"] as const;
  return (
    <div>
      <AutoRefresh types={["track.changed", "approval.created", "approval.decided", "run.finished"]} />
      <PageHeader
        title="Tracks"
        description="Pivot roles with evidence, gaps and a search strategy. Each approved track gets its own master resume."
        actions={
          <div className="flex items-center gap-2">
            <Link
              href="/tracks/new"
              data-testid="new-vertical"
              title="Describe a role in your own words; Headhunter asks a few questions and starts hunting for it"
              className={buttonVariants({ variant: "outline" })}
            >
              New vertical
            </Link>
            <ProposeButton busySince={busy?.since.toISOString() ?? null} review={hasTracks} />
          </div>
        }
      />
      {busy ? (
        <div
          className="mb-4 rounded-md border border-sky-200 bg-sky-50 px-3 py-2 text-sm text-sky-800"
          data-testid="strategist-busy"
        >
          The Career Strategist is working (started {fmtAgo(busy.since.toISOString())}). Its proposals appear here for
          you to approve; this page updates when it's done.
        </div>
      ) : null}
      {rows.length === 0 ? (
        <Empty>
          No tracks yet. Finish the profile questionnaire, then ask the Strategist for proposals, or describe a role
          yourself with New vertical.
        </Empty>
      ) : null}
      {groups.map((g) => {
        const list = rows.filter((t) => t.status === g);
        if (!list.length) return null;
        return (
          <section key={g} className="mb-6">
            <h2 className="mb-2 text-sm font-semibold capitalize text-zinc-700">
              {g} ({list.length})
            </h2>
            <div className="space-y-3">
              {list.map((t) => {
                const h = t.hypothesis as unknown as RoleHypothesis & { unknownRefs?: string[]; origin?: string };
                const fu = f[t.id] ?? { matched: 0, tierA: 0, tierB: 0 };
                return (
                  <Card key={t.id} data-testid="track-card">
                    <CardHeader>
                      <CardTitle className="flex items-center gap-2">
                        {t.title}
                        <StatusBadge status={t.status} />
                        <Badge>{h.family}</Badge>
                        <Badge>{h.seniority}</Badge>
                        <Badge tone={h.pivotDistance === "stretch" ? "warn" : "info"}>{h.pivotDistance}</Badge>
                        {h.origin === "owner" ? <Badge tone="dark">your request</Badge> : null}
                      </CardTitle>
                      {t.resumeDocumentId ? (
                        <Link href={`/studio?doc=${t.resumeDocumentId}`} className="text-xs underline">
                          Track master resume
                        </Link>
                      ) : null}
                    </CardHeader>
                    <CardContent className="grid grid-cols-[1fr_280px] gap-6 text-sm">
                      <div className="space-y-3">
                        <p>{cite(h.whyFit ?? "")}</p>
                        {h.gaps?.length ? (
                          <div>
                            <div className="text-xs font-semibold text-zinc-600">Gaps</div>
                            <ul className="mt-1 space-y-0.5 text-xs">
                              {h.gaps.map((gp) => (
                                <li key={gp.skill}>
                                  <Badge tone={gp.severity === "major" ? "bad" : "warn"}>{gp.severity}</Badge>{" "}
                                  {gp.skill}: {gp.mitigation}
                                </li>
                              ))}
                            </ul>
                          </div>
                        ) : null}
                        {h.resumeAngle ? (
                          <p className="text-xs text-zinc-600">
                            <span className="font-semibold">Resume angle:</span> {h.resumeAngle}
                          </p>
                        ) : null}
                        <TrackActions id={t.id} status={t.status} search={t.search} />
                      </div>
                      <div className="space-y-3">
                        <div className="grid grid-cols-3 gap-2">
                          <Stat label="Matched" value={fu.matched ?? 0} />
                          <Stat label="Tier A" value={fu.tierA ?? 0} />
                          <Stat label="Tier B" value={fu.tierB ?? 0} />
                        </div>
                        <div className="text-xs">
                          <div className="font-semibold text-zinc-600">Market signal</div>
                          <div>{h.marketSignal?.postings30d ?? 0} postings in 30 days (system data)</div>
                          <div className="text-zinc-500">
                            {(h.marketSignal?.regions ?? []).map((r) => `${r.region} ${r.count}`).join(" · ")}
                          </div>
                          {h.compBand ? (
                            <div className="mt-1">
                              Comp: {h.compBand.currency} {h.compBand.min.toLocaleString()}–
                              {h.compBand.max.toLocaleString()} ({h.compBand.basis})
                            </div>
                          ) : null}
                        </div>
                        <div className="text-xs">
                          <div className="font-semibold text-zinc-600">Evidence</div>
                          <div className="font-mono text-[10px] text-zinc-500">
                            {(h.transferableEvidence ?? []).join(" ") || "none cited"}
                          </div>
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          </section>
        );
      })}
    </div>
  );
}
