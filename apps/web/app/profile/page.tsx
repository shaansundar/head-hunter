import { FACT_KINDS, type FactKind, LOGISTICS_KEYS } from "@hh/core";
import {
  buildMasterProfile,
  desc,
  getDb,
  getSetting,
  latestQuestionnaire,
  listFacts,
  listQuestionBank,
  profileImports,
} from "@hh/db";
import Link from "next/link";
import YAML from "yaml";
import { JsonView } from "@/components/json-view";
import { AutoRefresh } from "@/components/live";
import { LocationPolicyEditor, LogisticsRow, QuestionBankForm } from "@/components/profile/editors";
import { FactCard } from "@/components/profile/fact-card";
import { GithubImport, RerunQuestionnaire, ResumeUpload } from "@/components/profile/importers";
import { Questionnaire } from "@/components/questionnaire/questionnaire";
import { StatusBadge } from "@/components/status-badge";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Empty, Meter, PageHeader } from "@/components/ui/page";
import { Table, Td, Th, Tr } from "@/components/ui/table";
import { questionnaireView } from "@/lib/questionnaire";
import { cn, fmtAgo } from "@/lib/utils";

export const dynamic = "force-dynamic";

const TABS = ["overview", "facts", "preferences", "logistics", "questions", "import"] as const;

export default async function ProfilePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const sp = await searchParams;
  // Until the questionnaire is done, Profile opens it (ADR 007); `?tab=` always shows the tabs.
  if (!sp.tab) {
    const q = await latestQuestionnaire();
    if (q?.status !== "done")
      return <Questionnaire initial={await questionnaireView(q?.status === "active" ? q : null)} />;
  }
  const tab = (TABS as readonly string[]).includes(sp.tab ?? "") ? (sp.tab as (typeof TABS)[number]) : "overview";
  const profile = await buildMasterProfile();
  const unconfirmed = await listFacts({ verified: false });
  return (
    <div>
      <AutoRefresh types={["fact.changed", "profile.imported"]} />
      <PageHeader
        title="Profile"
        description="Your career knowledge base: every claim an agent makes must trace back to a fact here."
        actions={<RerunQuestionnaire />}
      />
      <div className="mb-4 flex gap-1 border-b border-zinc-200">
        {TABS.map((t) => (
          <Link
            key={t}
            href={`/profile?tab=${t}`}
            className={cn(
              "border-b-2 px-3 py-1.5 text-sm capitalize",
              tab === t ? "border-zinc-900 font-medium" : "border-transparent text-zinc-500 hover:text-zinc-800",
            )}
          >
            {t}
            {t === "facts" && unconfirmed.length ? (
              <span className="ml-1 rounded bg-amber-100 px-1 text-[10px] text-amber-800">{unconfirmed.length}</span>
            ) : null}
          </Link>
        ))}
      </div>
      {tab === "overview" ? <Overview profile={profile} unconfirmed={unconfirmed.length} /> : null}
      {tab === "facts" ? <FactsTab sp={sp} /> : null}
      {tab === "preferences" ? <PreferencesTab /> : null}
      {tab === "logistics" ? <LogisticsTab /> : null}
      {tab === "questions" ? <QuestionsTab /> : null}
      {tab === "import" ? <ImportTab /> : null}
    </div>
  );
}

function Overview({
  profile: p,
  unconfirmed,
}: {
  profile: Awaited<ReturnType<typeof buildMasterProfile>>;
  unconfirmed: number;
}) {
  return (
    <div className="grid grid-cols-[1fr_300px] gap-4">
      <div className="space-y-4">
        <Card>
          <CardContent>
            <div className="text-lg font-semibold">{p.basics.name ?? "Name unknown"}</div>
            <div className="text-sm text-zinc-600">{p.basics.headline ?? "No headline yet"}</div>
            <div className="mt-1 text-xs text-zinc-500">
              {[p.basics.email, p.basics.phone, p.basics.location].filter(Boolean).join(" · ")}
            </div>
            {p.summary ? <p className="mt-2 text-sm">{p.summary}</p> : null}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Experience</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {p.experiences.length === 0 ? <Empty>Run the profile questionnaire to fill this in.</Empty> : null}
            {p.experiences.map((e) => (
              <div key={e.fact.id}>
                <div className="text-sm font-medium">
                  {String(e.fact.body.title)} · {String(e.fact.body.org)}{" "}
                  <span className="font-mono text-xs text-zinc-400">{e.fact.ref}</span>
                </div>
                <div className="text-xs text-zinc-500">
                  {String(e.fact.body.start ?? "?")} – {String(e.fact.body.end ?? "present")}
                  {e.fact.body.location ? ` · ${String(e.fact.body.location)}` : ""}
                </div>
                <ul className="mt-1 list-disc pl-5 text-sm">
                  {e.achievements.map((a) => (
                    <li key={a.id}>
                      {String(a.body.text)} <span className="font-mono text-[10px] text-zinc-400">{a.ref}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Skills</CardTitle>
          </CardHeader>
          <CardContent className="space-y-1 text-sm">
            {Object.entries(p.skills).map(([cat, list]) => (
              <div key={cat}>
                <span className="font-medium">{cat}:</span> {list.map((s) => s.name).join(", ")}
              </div>
            ))}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Education, projects, certifications</CardTitle>
          </CardHeader>
          <CardContent className="space-y-1 text-sm">
            {[...p.education, ...p.projects, ...p.certifications, ...p.awards, ...p.publications].map((f) => (
              <div key={f.id}>
                <Badge>{f.kind}</Badge> {f.subject}
              </div>
            ))}
          </CardContent>
        </Card>
      </div>
      <div className="space-y-4">
        <Card>
          <CardHeader>
            <CardTitle>Completeness</CardTitle>
          </CardHeader>
          <CardContent>
            <Meter
              label={`${p.completeness.score}% of schema fields`}
              used={p.completeness.filled}
              cap={p.completeness.total}
            />
            {p.completeness.missing.length ? (
              <ul className="mt-2 list-disc pl-4 text-xs text-zinc-500">
                {p.completeness.missing.map((m) => (
                  <li key={m}>{m}</li>
                ))}
              </ul>
            ) : null}
            {unconfirmed ? (
              <Link href="/profile?tab=facts&verified=false" className="mt-2 block text-xs text-amber-700 underline">
                {unconfirmed} facts waiting for confirmation
              </Link>
            ) : null}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

async function FactsTab({ sp }: { sp: Record<string, string | undefined> }) {
  const kinds = sp.kind ? ([sp.kind] as FactKind[]) : undefined;
  const verified = sp.verified === "true" ? true : sp.verified === "false" ? false : undefined;
  const rows = await listFacts({ kinds, source: sp.source, verified, search: sp.q });
  const qs = (patch: Record<string, string | undefined>) => {
    const p = new URLSearchParams(
      Object.entries({ ...sp, tab: "facts", ...patch }).filter(([, v]) => v !== undefined && v !== "") as [
        string,
        string,
      ][],
    );
    return `/profile?${p.toString()}`;
  };
  return (
    <div>
      <form className="mb-3 flex gap-2" action="/profile">
        <input type="hidden" name="tab" value="facts" />
        <input
          name="q"
          defaultValue={sp.q}
          placeholder="Search facts…"
          className="h-8 w-72 rounded-md border border-zinc-300 px-2 text-sm"
        />
        <button className="rounded-md border border-zinc-300 px-3 text-sm">Search</button>
      </form>
      <div className="mb-2 flex flex-wrap gap-2 text-xs">
        <Link href={qs({ kind: undefined })} className={!sp.kind ? "font-semibold" : "text-zinc-500"}>
          all kinds
        </Link>
        {FACT_KINDS.map((k) => (
          <Link key={k} href={qs({ kind: k })} className={sp.kind === k ? "font-semibold" : "text-zinc-500"}>
            {k}
          </Link>
        ))}
      </div>
      <div className="mb-3 flex gap-2 text-xs">
        {[
          ["any", undefined],
          ["unconfirmed", "false"],
          ["verified", "true"],
        ].map(([label, v]) => (
          <Link
            key={label}
            href={qs({ verified: v })}
            className={sp.verified === v ? "font-semibold" : "text-zinc-500"}
          >
            {label}
          </Link>
        ))}
        <span className="text-zinc-300">|</span>
        {["resume", "linkedin", "interview", "github", "user_edit", "inferred"].map((s) => (
          <Link
            key={s}
            href={qs({ source: sp.source === s ? undefined : s })}
            className={sp.source === s ? "font-semibold" : "text-zinc-500"}
          >
            {s}
          </Link>
        ))}
      </div>
      {rows.length === 0 ? <Empty>No facts match.</Empty> : null}
      <div className="space-y-2">
        {rows.map((f) => (
          <FactCard key={f.id} fact={f} />
        ))}
      </div>
    </div>
  );
}

async function PreferencesTab() {
  const policy = await getSetting("location_policy");
  const prefs = await listFacts({ kinds: ["preference", "constraint"] });
  return (
    <div className="grid grid-cols-2 gap-4">
      <Card>
        <CardHeader>
          <CardTitle>Location policy (SPEC §7.4)</CardTitle>
        </CardHeader>
        <CardContent>
          <LocationPolicyEditor yaml={YAML.stringify(policy)} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Preferences and constraints</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          {prefs.length === 0 ? <Empty>The profile questionnaire's last questions fill this in.</Empty> : null}
          {prefs.map((f) => (
            <FactCard key={f.id} fact={f} compact />
          ))}
        </CardContent>
      </Card>
    </div>
  );
}

async function LogisticsTab() {
  const rows = await listFacts({ kinds: ["logistics"] });
  const byKey = new Map(rows.map((r) => [String(r.body.key), r]));
  const keys = [...new Set([...LOGISTICS_KEYS, ...byKey.keys()])];
  return (
    <Card>
      <CardHeader>
        <CardTitle>Logistics (reused on every application form)</CardTitle>
      </CardHeader>
      <CardContent>
        {keys.map((k) => {
          const f = byKey.get(k);
          return (
            <LogisticsRow
              key={k}
              k={k}
              value={f?.body.value}
              note={typeof f?.body.note === "string" ? f.body.note : null}
              source={f?.source}
              verified={f?.verified}
            />
          );
        })}
      </CardContent>
    </Card>
  );
}

async function QuestionsTab() {
  const rows = await listQuestionBank();
  return (
    <Card>
      <CardHeader>
        <CardTitle>Question bank</CardTitle>
      </CardHeader>
      <CardContent>
        <QuestionBankForm />
        <Table className="mt-3">
          <thead>
            <tr>
              <Th>Question</Th>
              <Th>Answer</Th>
              <Th>Scope</Th>
              <Th>Source</Th>
              <Th className="text-right">Used</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <Tr key={r.id}>
                <Td>{r.question}</Td>
                <Td className="max-w-md truncate">
                  {typeof r.answer === "string" ? r.answer : JSON.stringify(r.answer)}
                </Td>
                <Td className="text-xs">
                  {r.scope}
                  {r.scopeValue ? `: ${r.scopeValue}` : ""}
                </Td>
                <Td className="text-xs">{r.source}</Td>
                <Td className="text-right text-xs">{r.timesUsed}</Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      </CardContent>
    </Card>
  );
}

async function ImportTab() {
  const imports = await getDb().select().from(profileImports).orderBy(desc(profileImports.createdAt)).limit(20);
  const latest = imports.find((i) => i.rmdDraft);
  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="flex flex-wrap items-center gap-6">
          <ResumeUpload />
          <GithubImport />
          <span className="text-xs text-zinc-500">LinkedIn import runs through the browser runtime (Phase 8).</span>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Imports</CardTitle>
        </CardHeader>
        <CardContent>
          {imports.length === 0 ? <Empty>No imports yet.</Empty> : null}
          {imports.map((i) => (
            <div key={i.id} className="flex items-center gap-3 border-b border-zinc-100 py-1.5 text-sm">
              <StatusBadge status={i.status} />
              <span className="font-medium">{i.source}</span>
              <span className="text-zinc-500">{i.filename}</span>
              <span className="text-xs text-zinc-400">
                {i.factCount} facts · {fmtAgo(i.createdAt)}
              </span>
              {i.runId ? (
                <Link href={`/runs/${i.runId}`} className="text-xs underline">
                  run
                </Link>
              ) : null}
              {i.error ? <span className="text-xs text-red-600">{i.error}</span> : null}
            </div>
          ))}
        </CardContent>
      </Card>
      {latest?.rmdDraft ? (
        <Card>
          <CardHeader>
            <CardTitle>Master resume draft (RMD)</CardTitle>
            <Link href="/studio" className="text-xs underline">
              Open in Resume Studio
            </Link>
          </CardHeader>
          <CardContent>
            <JsonView value={latest.rmdDraft} />
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
