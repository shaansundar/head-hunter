import { asc, contacts, desc, getDb, getPool, outreachMessages, outreachThreads } from "@hh/db";
import Link from "next/link";
import { AutoRefresh } from "@/components/live";
import { StatusBadge } from "@/components/status-badge";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, PageHeader } from "@/components/ui/page";
import { Table, Td, Th, Tr } from "@/components/ui/table";
import { fmtAgo } from "@/lib/utils";

export const dynamic = "force-dynamic";

const ROLE: Record<string, string> = {
  hiring_manager: "hiring manager",
  recruiter: "recruiter",
  peer: "peer",
  other: "other",
};

/** People CRM, threads and sequences (SPEC §13). */
export default async function OutreachPage() {
  const db = getDb();
  const [people, threads, messages, variants] = await Promise.all([
    db.select().from(contacts).orderBy(desc(contacts.updatedAt)).limit(200),
    db.select().from(outreachThreads).orderBy(desc(outreachThreads.updatedAt)).limit(200),
    db.select().from(outreachMessages).orderBy(asc(outreachMessages.step)),
    getPool().query<{ variant: string; sent: number; replied: number }>(
      `select coalesce(t.variant, '?') as variant, count(*) filter (where m.status = 'sent')::int as sent,
              count(distinct t.id) filter (where t.status = 'replied')::int as replied
         from outreach_threads t join outreach_messages m on m.thread_id = t.id group by 1 order by 1`,
    ),
  ]);
  const byThread = new Map<string, typeof messages>();
  for (const m of messages) byThread.set(m.threadId, [...(byThread.get(m.threadId) ?? []), m]);
  const person = new Map(people.map((p) => [p.id, p]));
  return (
    <div>
      <AutoRefresh types={["approval.decided", "email.triaged", "breaker", "action"]} />
      <PageHeader title="Outreach" description="People, threads, sequences and reply states." />
      {people.length === 0 ? (
        <Empty>No contacts yet. They're found automatically after an application is submitted.</Empty>
      ) : (
        <div className="space-y-4">
          <div className="grid grid-cols-4 gap-3">
            {variants.rows.map((v) => (
              <Card key={v.variant}>
                <CardContent className="py-3 text-sm">
                  <div className="text-xs text-zinc-500">Variant {v.variant}</div>
                  <div className="font-semibold">
                    {v.replied}/{v.sent} replied {v.sent ? `(${Math.round((v.replied / v.sent) * 100)}%)` : ""}
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
          <Card>
            <CardHeader>
              <CardTitle>Threads ({threads.length})</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {threads.map((t) => {
                const p = person.get(t.contactId);
                return (
                  <div key={t.id} className="rounded border border-zinc-200 p-2" data-testid="thread">
                    <div className="mb-1 flex items-center gap-2 text-sm">
                      <Badge>{t.channel}</Badge>
                      <span className="font-medium">{p?.fullName}</span>
                      <span className="text-zinc-500">
                        {p?.title} · {p?.companyName}
                      </span>
                      <StatusBadge status={t.status} />
                      {t.channel === "linkedin" && t.inviteStatus !== "none" ? (
                        <Badge tone="info">invite {t.inviteStatus}</Badge>
                      ) : null}
                      {t.variant ? <Badge>variant {t.variant}</Badge> : null}
                    </div>
                    <ol className="space-y-1 text-xs">
                      {(byThread.get(t.id) ?? []).map((m) => (
                        <li key={m.id} className="flex items-start gap-2">
                          <span className="w-14 shrink-0 text-zinc-500">step {m.step}</span>
                          <StatusBadge status={m.status} />
                          <span className="line-clamp-2 text-zinc-700">
                            {m.subject ? <strong>{m.subject}: </strong> : null}
                            {m.body || "(invite without a note)"}
                          </span>
                          <span className="ml-auto shrink-0 text-zinc-400">
                            {m.sentAt
                              ? `sent ${fmtAgo(m.sentAt)}`
                              : m.scheduledFor
                                ? `due ${fmtAgo(m.scheduledFor)}`
                                : ""}
                          </span>
                        </li>
                      ))}
                    </ol>
                  </div>
                );
              })}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>People ({people.length})</CardTitle>
            </CardHeader>
            <CardContent>
              <Table>
                <thead>
                  <Tr>
                    <Th>Name</Th>
                    <Th>Role</Th>
                    <Th>Company</Th>
                    <Th>Email</Th>
                    <Th>LinkedIn</Th>
                    <Th>Last contacted</Th>
                  </Tr>
                </thead>
                <tbody>
                  {people.map((p) => (
                    <Tr key={p.id} data-testid="person">
                      <Td>
                        {p.fullName}
                        <div className="text-xs text-zinc-500">{p.title}</div>
                      </Td>
                      <Td>{ROLE[p.roleType] ?? p.roleType}</Td>
                      <Td>{p.companyName}</Td>
                      <Td>
                        {p.email ? (
                          <>
                            {p.email}{" "}
                            <Badge
                              tone={
                                p.emailStatus === "verified" ? "good" : p.emailStatus === "invalid" ? "bad" : "warn"
                              }
                            >
                              {p.emailStatus}
                            </Badge>
                          </>
                        ) : (
                          "—"
                        )}
                      </Td>
                      <Td>
                        {p.linkedinUrl ? (
                          <Link className="underline" href={p.linkedinUrl} target="_blank">
                            profile
                          </Link>
                        ) : (
                          "—"
                        )}
                      </Td>
                      <Td>
                        {p.doNotContact ? <Badge tone="bad">do not contact</Badge> : null}{" "}
                        {p.lastContactedAt ? fmtAgo(p.lastContactedAt) : "never"}
                      </Td>
                    </Tr>
                  ))}
                </tbody>
              </Table>
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}
