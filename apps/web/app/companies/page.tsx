import { companies, desc, getDb, getPool, sources } from "@hh/db";
import { AutoRefresh } from "@/components/live";
import { StatusBadge } from "@/components/status-badge";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, PageHeader } from "@/components/ui/page";
import { Table, Td, Th, Tr } from "@/components/ui/table";
import { fmtAgo } from "@/lib/utils";
import { AddCompany, CompanyActions } from "./client";

export const dynamic = "force-dynamic";

export default async function CompaniesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const sp = await searchParams;
  const all = await getDb()
    .select()
    .from(companies)
    .orderBy(desc(companies.watch), desc(companies.priority), companies.name)
    .limit(500);
  const rows =
    sp.filter === "watch"
      ? all.filter((c) => c.watch)
      : sp.filter === "blocked"
        ? all.filter((c) => c.blocklisted)
        : all;
  const srcs = await getDb().select().from(sources);
  const counts = await getPool().query<{ company_id: string; n: number }>(
    "select company_id, count(*)::int as n from job_postings group by company_id",
  );
  const byCompany = new Map(counts.rows.map((r) => [r.company_id, r.n]));
  return (
    <div>
      <AutoRefresh types={["company.changed", "source.swept", "source.paused"]} />
      <PageHeader title="Companies" description="The company registry: watchlist, ATS boards, blocklist." />
      <Card className="mb-4">
        <CardContent>
          <AddCompany />
        </CardContent>
      </Card>
      <div className="mb-2 flex gap-2 text-xs">
        {[
          ["all", undefined],
          ["watchlist", "watch"],
          ["blocklist", "blocked"],
        ].map(([l, v]) => (
          <a
            key={l}
            href={v ? `/companies?filter=${v}` : "/companies"}
            className={sp.filter === v ? "font-semibold" : "text-zinc-500"}
          >
            {l}
          </a>
        ))}
      </div>
      {rows.length === 0 ? (
        <Empty>No companies yet. They appear as sources are swept, or add one above.</Empty>
      ) : (
        <Card className="mb-6">
          <Table>
            <thead>
              <tr>
                <Th>Company</Th>
                <Th>ATS</Th>
                <Th>Region</Th>
                <Th className="text-right">Postings</Th>
                <Th>Last swept</Th>
                <Th>Watch · priority · blocklist</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((c) => (
                <Tr key={c.id} data-testid="company-row">
                  <Td>
                    <div className="font-medium">{c.name}</div>
                    <div className="text-xs text-zinc-400">{c.domain ?? ""}</div>
                  </Td>
                  <Td className="text-xs">
                    {c.atsType ? (
                      <Badge tone="info">
                        {c.atsType}: {c.atsSlug}
                      </Badge>
                    ) : (
                      <span className="text-zinc-400">unresolved</span>
                    )}
                  </Td>
                  <Td className="text-xs">{c.hqRegion ?? ""}</Td>
                  <Td className="text-right tabular-nums">{byCompany.get(c.id) ?? 0}</Td>
                  <Td className="text-xs text-zinc-500">{c.lastSweptAt ? fmtAgo(c.lastSweptAt) : "—"}</Td>
                  <Td>
                    <CompanyActions
                      id={c.id}
                      watch={c.watch}
                      blocklisted={c.blocklisted}
                      priority={c.priority}
                      hasAts={!!c.atsType}
                    />
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
      <Card>
        <CardHeader>
          <CardTitle>Sources</CardTitle>
        </CardHeader>
        <CardContent>
          <Table>
            <thead>
              <tr>
                <Th>Type</Th>
                <Th>Key</Th>
                <Th>Health</Th>
                <Th>Last run</Th>
                <Th className="text-right">Last count</Th>
                <Th>Error</Th>
              </tr>
            </thead>
            <tbody>
              {srcs.map((s) => (
                <Tr key={s.id}>
                  <Td>{s.type}</Td>
                  <Td className="font-mono text-xs">{s.key}</Td>
                  <Td>
                    <StatusBadge status={s.enabled ? s.health.status : "paused"} />
                  </Td>
                  <Td className="text-xs">{s.lastRunAt ? fmtAgo(s.lastRunAt) : "never"}</Td>
                  <Td className="text-right tabular-nums">{s.health.lastCount}</Td>
                  <Td className="max-w-xs truncate text-xs text-red-600">{s.health.lastError ?? ""}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
