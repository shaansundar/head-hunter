import {
  applyingQuality,
  costPerApplication,
  funnelByMethodAndTemplate,
  funnelBySource,
  funnelByTrack,
  outreachStats,
  safetyCounters,
  scorerAgreementTrend,
  timeToResponse,
} from "@hh/db";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page";
import { Table, Td, Th, Tr } from "@/components/ui/table";

export const dynamic = "force-dynamic";

const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : "—");

function Metric({ label, value, target, ok }: { label: string; value: string; target: string; ok: boolean | null }) {
  return (
    <div className="rounded-md border border-zinc-200 bg-white px-3 py-2" data-testid="metric">
      <div className="text-xs text-zinc-500">{label}</div>
      <div className="flex items-center gap-2">
        <span className="text-lg font-semibold tabular-nums">{value}</span>
        {ok === null ? <Badge>no data</Badge> : <Badge tone={ok ? "good" : "warn"}>target {target}</Badge>}
      </div>
    </div>
  );
}

/** Analytics (SPEC §2, §13): every number is a query over the raw tables (packages/db/src/analytics.ts). */
export default async function AnalyticsPage() {
  const [tracks, sources, mt, outreach, ttr, cost, trend, quality, safety] = await Promise.all([
    funnelByTrack(),
    funnelBySource(),
    funnelByMethodAndTemplate(),
    outreachStats(),
    timeToResponse(),
    costPerApplication(),
    scorerAgreementTrend(),
    applyingQuality(),
    safetyCounters(),
  ]);
  const latest = trend.at(-1);
  const hm = outreach.hiringManagerEmail;
  return (
    <div className="space-y-4">
      <PageHeader title="Analytics" description="What's working: funnels, replies, time to response and cost." />
      <div className="grid grid-cols-4 gap-3">
        <Metric
          label="Scorer agreement (latest week)"
          value={latest ? `${latest.pct}%` : "—"}
          target="≥ 80%"
          ok={latest ? latest.pct >= 80 : null}
        />
        <Metric
          label="Unassisted adapter success"
          value={pct(quality.adapter_unassisted, quality.adapter_total)}
          target="≥ 90%"
          ok={quality.adapter_total ? quality.adapter_unassisted / quality.adapter_total >= 0.9 : null}
        />
        <Metric
          label="Submissions with evidence"
          value={pct(quality.with_evidence, quality.submitted)}
          target="≥ 95%"
          ok={quality.submitted ? quality.with_evidence / quality.submitted >= 0.95 : null}
        />
        <Metric
          label="Hiring-manager email replies"
          value={pct(hm.replied, hm.sent)}
          target="≥ 15%"
          ok={hm.sent ? hm.replied / hm.sent >= 0.15 : null}
        />
        <Metric
          label="Cost per application"
          value={cost.perApplication === null ? "—" : `$${cost.perApplication.toFixed(2)}`}
          target="$1–3 (estimate)"
          ok={cost.perApplication === null ? null : cost.perApplication <= cost.estimate.high}
        />
        <Metric
          label="Median time to response"
          value={ttr.medianDays === null ? "—" : `${ttr.medianDays.toFixed(1)} days`}
          target="n/a"
          ok={ttr.medianDays === null ? null : true}
        />
        <Metric
          label="Duplicate applications"
          value={String(safety.duplicate_applications)}
          target="0"
          ok={safety.duplicate_applications === 0}
        />
        <Metric
          label="Unapproved sends / LinkedIn trips"
          value={`${safety.unapproved_sends} / ${safety.linkedin_trips}`}
          target="0"
          ok={safety.unapproved_sends === 0 && safety.linkedin_trips === 0}
        />
      </div>
      <Card>
        <CardHeader>
          <CardTitle>Funnel by track</CardTitle>
        </CardHeader>
        <CardContent>
          <Table data-testid="funnel-track">
            <thead>
              <Tr>
                <Th>Track</Th>
                <Th>Matched</Th>
                <Th>Shortlisted</Th>
                <Th>Packaged</Th>
                <Th>Applied</Th>
                <Th>Responded</Th>
                <Th>Interviewing</Th>
                <Th>Offers</Th>
              </Tr>
            </thead>
            <tbody>
              {tracks.map((t) => (
                <Tr key={t.key}>
                  <Td>{t.label}</Td>
                  <Td>{t.matched}</Td>
                  <Td>{t.shortlisted}</Td>
                  <Td>{t.packaged}</Td>
                  <Td>{t.applied}</Td>
                  <Td>
                    {t.responded} <span className="text-xs text-zinc-400">{pct(t.responded, t.applied)}</span>
                  </Td>
                  <Td>{t.interviewing}</Td>
                  <Td>{t.offers}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </CardContent>
      </Card>
      <div className="grid grid-cols-2 gap-4">
        <Card>
          <CardHeader>
            <CardTitle>By source</CardTitle>
          </CardHeader>
          <CardContent>
            <Table data-testid="funnel-source">
              <thead>
                <Tr>
                  <Th>Source</Th>
                  <Th>Postings</Th>
                  <Th>Eligible</Th>
                  <Th>Tier A</Th>
                  <Th>Applied</Th>
                  <Th>Responded</Th>
                </Tr>
              </thead>
              <tbody>
                {sources.map((s) => (
                  <Tr key={s.source}>
                    <Td>{s.source}</Td>
                    <Td>{s.postings}</Td>
                    <Td>{s.eligible}</Td>
                    <Td>{s.tier_a}</Td>
                    <Td>{s.applied}</Td>
                    <Td>{s.responded}</Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Outreach</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <Table data-testid="outreach-channel">
              <thead>
                <Tr>
                  <Th>Channel</Th>
                  <Th>Threads</Th>
                  <Th>Sent</Th>
                  <Th>Replied</Th>
                </Tr>
              </thead>
              <tbody>
                {outreach.byChannel.map((c) => (
                  <Tr key={c.channel}>
                    <Td>{c.channel}</Td>
                    <Td>{c.threads}</Td>
                    <Td>{c.sent}</Td>
                    <Td>
                      {c.replied} <span className="text-xs text-zinc-400">{pct(c.replied, c.sent)}</span>
                    </Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
            <Table data-testid="variants">
              <thead>
                <Tr>
                  <Th>First message</Th>
                  <Th>Variant</Th>
                  <Th>Sent</Th>
                  <Th>Reply rate</Th>
                </Tr>
              </thead>
              <tbody>
                {outreach.byVariant.map((v) => (
                  <Tr key={`${v.kind}${v.variant}`}>
                    <Td>{v.kind}</Td>
                    <Td>{v.variant}</Td>
                    <Td>{v.sent}</Td>
                    <Td>{pct(v.replied, v.sent)}</Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Applying by method and template</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <Table>
              <thead>
                <Tr>
                  <Th>Method</Th>
                  <Th>Applied</Th>
                  <Th>Responded</Th>
                  <Th>Needs a human</Th>
                </Tr>
              </thead>
              <tbody>
                {mt.byMethod.map((m) => (
                  <Tr key={m.method}>
                    <Td>{m.method}</Td>
                    <Td>{m.applied}</Td>
                    <Td>{m.responded}</Td>
                    <Td>{m.needs_human}</Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
            <Table>
              <thead>
                <Tr>
                  <Th>Template</Th>
                  <Th>Applied</Th>
                  <Th>Responded</Th>
                </Tr>
              </thead>
              <tbody>
                {mt.byTemplate.map((t) => (
                  <Tr key={t.template}>
                    <Td>{t.template}</Td>
                    <Td>{t.applied}</Td>
                    <Td>{t.responded}</Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Cost and scorer agreement</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <p data-testid="cost">
              {cost.applications} submitted applications · Claude ${cost.claudeUsd.toFixed(2)} · Monid $
              {cost.monidUsd.toFixed(2)} ·{" "}
              <strong>
                {cost.perApplication === null
                  ? "no applications yet"
                  : `$${cost.perApplication.toFixed(2)} per application`}
              </strong>{" "}
              (SPEC estimate ${cost.estimate.low}–{cost.estimate.high})
            </p>
            <Table data-testid="agreement">
              <thead>
                <Tr>
                  <Th>Week</Th>
                  <Th>Verdicts</Th>
                  <Th>Agreement</Th>
                </Tr>
              </thead>
              <tbody>
                {trend.map((w) => (
                  <Tr key={w.week}>
                    <Td>{w.week}</Td>
                    <Td>{w.verdicts}</Td>
                    <Td>{w.pct}%</Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
