import {
  agentRuns,
  asc,
  desc,
  eq,
  filterResults,
  getDb,
  inArray,
  jobPostings,
  jobSightings,
  matches,
  sql,
  timelineEvents,
  tracks,
} from "@hh/db";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AutoRefresh } from "@/components/live";
import { VerdictButtons } from "@/components/pipeline/verdict";
import { StatusBadge } from "@/components/status-badge";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page";
import { fmtDate } from "@/lib/utils";
import { JobExtras } from "./extras";

export const dynamic = "force-dynamic";

const SUB_MAX: Record<string, number> = {
  trackAlignment: 25,
  skillsCoverage: 25,
  seniorityFit: 15,
  domainRelevance: 10,
  locationFit: 10,
  compFit: 5,
  companySignal: 10,
};

export default async function JobPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const db = getDb();
  const [p] = await db.select().from(jobPostings).where(eq(jobPostings.id, id)).limit(1);
  if (!p) notFound();
  const [ms, fr, sightings, trackRows, events] = await Promise.all([
    db.select().from(matches).where(eq(matches.postingId, id)),
    db.select().from(filterResults).where(eq(filterResults.postingId, id)),
    db.select().from(jobSightings).where(eq(jobSightings.postingId, id)).orderBy(desc(jobSightings.seenAt)),
    db.select().from(tracks),
    db.select().from(timelineEvents).where(eq(timelineEvents.entityId, id)).orderBy(asc(timelineEvents.at)),
  ]);
  const runs = ms.length
    ? await db
        .select()
        .from(agentRuns)
        .where(inArray(sql`${agentRuns.entityRef}->>'id'`, [id, ...ms.map((m) => m.id)]))
        .orderBy(desc(agentRuns.startedAt))
        .limit(20)
    : [];
  const trackName = (tid: string) => trackRows.find((t) => t.id === tid)?.title ?? "global";
  const scope = p.remoteScope as { kind?: string; raw?: string; countries?: string[]; regions?: string[] } | null;
  return (
    <div>
      <AutoRefresh types={["match.scored", "match.verdict", "timeline", "application.changed"]} />
      <PageHeader
        title={p.title}
        description={
          <span className="flex flex-wrap items-center gap-2">
            {p.companyName} · {p.locations.map((l) => l.raw).join("; ") || "location not stated"} ·{" "}
            <Badge>{p.workplace}</Badge>
            <StatusBadge status={p.status} />
            <StatusBadge status={p.eligibility} />
            {p.applyUrl ? (
              <a href={p.applyUrl} target="_blank" rel="noreferrer" className="underline">
                Posting
              </a>
            ) : null}
          </span>
        }
      />
      <div className="grid grid-cols-[1fr_360px] gap-4">
        <div className="space-y-4">
          {ms.map((m) => {
            const r = (m.rationale ?? {}) as {
              eligibilityReason?: string;
              strengths?: string[];
              mustHaveGaps?: string[];
              redFlags?: string[];
              pivotAngle?: string;
              keywords?: string[];
              confidence?: number;
            };
            return (
              <Card key={m.id} data-testid="match-card">
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    {trackName(m.trackId)}
                    {m.score !== null ? (
                      <Badge tone={m.tier === "A" ? "good" : m.tier === "B" ? "info" : "neutral"}>
                        {Math.round(m.score)} · tier {m.tier}
                      </Badge>
                    ) : (
                      <StatusBadge status={m.status} />
                    )}
                    <StatusBadge status={m.eligibility} />
                  </CardTitle>
                  <VerdictButtons matchId={m.id} verdict={m.userVerdict} />
                </CardHeader>
                <CardContent className="space-y-3 text-sm">
                  {r.eligibilityReason ? <p className="text-xs text-zinc-600">{r.eligibilityReason}</p> : null}
                  {m.subscores ? (
                    <div className="grid grid-cols-2 gap-x-6 gap-y-1">
                      {Object.entries(SUB_MAX).map(([k, max]) => {
                        const v = (m.subscores as Record<string, number>)[k] ?? 0;
                        return (
                          <div key={k} className="text-xs">
                            <div className="flex justify-between">
                              <span className="text-zinc-600">{k}</span>
                              <span className="tabular-nums">
                                {v}/{max}
                              </span>
                            </div>
                            <div className="mt-0.5 h-1 rounded bg-zinc-100">
                              <div className="h-1 rounded bg-zinc-800" style={{ width: `${(v / max) * 100}%` }} />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                  {r.pivotAngle ? (
                    <p>
                      <span className="font-semibold">Angle:</span> {r.pivotAngle}
                    </p>
                  ) : null}
                  {[
                    ["Strengths", r.strengths],
                    ["Must-have gaps", r.mustHaveGaps],
                    ["Red flags", r.redFlags],
                  ].map(([label, list]) =>
                    (list as string[] | undefined)?.length ? (
                      <div key={label as string}>
                        <div className="text-xs font-semibold text-zinc-600">{label as string}</div>
                        <ul className="list-disc pl-5 text-xs">
                          {(list as string[]).map((x) => (
                            <li key={x}>{x}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null,
                  )}
                  {r.keywords?.length ? (
                    <p className="text-xs text-zinc-500">Keywords: {r.keywords.join(", ")}</p>
                  ) : null}
                </CardContent>
              </Card>
            );
          })}
          <JobExtras postingId={id} matchIds={ms.map((m) => m.id)} />
          <Card>
            <CardHeader>
              <CardTitle>Description</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="max-h-[60vh] overflow-y-auto text-sm leading-relaxed whitespace-pre-wrap">
                {p.descriptionMd || "No description."}
              </div>
            </CardContent>
          </Card>
        </div>
        <div className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>Eligibility filters</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 text-xs">
              {fr.map((f) => (
                <div key={f.id}>
                  <div className="flex items-center gap-2">
                    <span className="font-medium">{trackName(f.trackId)}</span>
                    {f.passed ? <Badge tone="good">passed</Badge> : <Badge tone="bad">{f.reasons.join(", ")}</Badge>}
                  </div>
                  {Object.entries(f.details).map(([k, v]) => (
                    <div key={k} className="text-zinc-500">
                      {k}: {String(v)}
                    </div>
                  ))}
                </div>
              ))}
              {scope ? (
                <div className="text-zinc-500">
                  Remote scope: {scope.kind} {scope.raw ? `("${scope.raw.slice(0, 80)}")` : ""}
                </div>
              ) : null}
              {p.salary ? (
                <div>
                  Salary: {[p.salary.min, p.salary.max].filter(Boolean).join("–")} {p.salary.currency} /{" "}
                  {p.salary.period}
                </div>
              ) : null}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Sightings</CardTitle>
            </CardHeader>
            <CardContent className="space-y-1 text-xs">
              {sightings.map((s) => (
                <div key={s.id} className="flex justify-between gap-2">
                  <span className="font-medium">{s.sourceType}</span>
                  {s.url ? (
                    <a href={s.url} className="truncate underline" target="_blank" rel="noreferrer">
                      {s.externalId}
                    </a>
                  ) : null}
                  <span className="text-zinc-400">{fmtDate(s.seenAt)}</span>
                </div>
              ))}
              <div className="text-zinc-400">
                First seen {fmtDate(p.firstSeenAt)} · posted {fmtDate(p.postedAt)}
              </div>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Agent runs</CardTitle>
            </CardHeader>
            <CardContent className="space-y-1 text-xs">
              {runs.length === 0 ? <span className="text-zinc-400">None yet.</span> : null}
              {runs.map((r) => (
                <Link key={r.id} href={`/runs/${r.id}`} className="flex justify-between hover:underline">
                  <span>{r.agent}</span>
                  <StatusBadge status={r.status} />
                </Link>
              ))}
            </CardContent>
          </Card>
          {events.length ? (
            <Card>
              <CardHeader>
                <CardTitle>Timeline</CardTitle>
              </CardHeader>
              <CardContent className="space-y-1 text-xs">
                {events.map((e) => (
                  <div key={e.id}>
                    {fmtDate(e.at)} · {e.type} {e.toState ? `→ ${e.toState}` : ""}
                  </div>
                ))}
              </CardContent>
            </Card>
          ) : null}
        </div>
      </div>
    </div>
  );
}
