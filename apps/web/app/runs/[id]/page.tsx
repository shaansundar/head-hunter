import { agentRuns, agentSteps, asc, eq, getDb } from "@hh/db";
import Link from "next/link";
import { notFound } from "next/navigation";
import { JsonView } from "@/components/json-view";
import { AutoRefresh } from "@/components/live";
import { StatusBadge } from "@/components/status-badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PageHeader, Stat } from "@/components/ui/page";
import { fmtDate, fmtUsd } from "@/lib/utils";
import { ReplayButton } from "./replay";

export const dynamic = "force-dynamic";

const STEP_COLOR: Record<string, string> = {
  llm_call: "border-l-zinc-800",
  tool_call: "border-l-sky-500",
  tool_result: "border-l-emerald-500",
  note: "border-l-amber-500",
};

export default async function RunDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const db = getDb();
  const [run] = await db.select().from(agentRuns).where(eq(agentRuns.id, id)).limit(1);
  if (!run) notFound();
  const steps = await db.select().from(agentSteps).where(eq(agentSteps.runId, id)).orderBy(asc(agentSteps.seq));
  const children = await db.select().from(agentRuns).where(eq(agentRuns.parentRunId, id));
  return (
    <div>
      <AutoRefresh types={["run.step", "run.finished", "run.suspended"]} />
      <PageHeader
        title={`${run.agent} run`}
        description={
          <span className="flex items-center gap-2">
            <StatusBadge status={run.status} /> {fmtDate(run.startedAt)} · {run.model} · effort {run.effort} · prompt{" "}
            {run.promptVersion ?? "—"}
            {run.dryRun ? " · dry-run" : ""}
          </span>
        }
        actions={<ReplayButton runId={run.id} />}
      />
      <Card className="mb-4">
        <CardContent className="grid grid-cols-6 gap-4">
          <Stat label="Tokens in" value={run.tokensIn.toLocaleString()} />
          <Stat label="Tokens out" value={run.tokensOut.toLocaleString()} />
          <Stat label="Cache read" value={run.cacheRead.toLocaleString()} />
          <Stat label="Cache write" value={run.cacheWrite.toLocaleString()} />
          <Stat label="Cost" value={fmtUsd(run.costUsd, 4)} />
          <Stat label="Steps" value={steps.length} />
        </CardContent>
      </Card>
      {run.error ? (
        <div className="mb-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          {run.error}
        </div>
      ) : null}
      <div className="grid grid-cols-2 gap-4">
        <Card>
          <CardHeader>
            <CardTitle>Input</CardTitle>
          </CardHeader>
          <CardContent>
            <JsonView value={run.input} />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Output</CardTitle>
          </CardHeader>
          <CardContent>
            <JsonView value={run.output} />
          </CardContent>
        </Card>
      </div>
      {run.parentRunId || children.length ? (
        <div className="mt-4 text-sm">
          {run.parentRunId ? (
            <Link className="underline" href={`/runs/${run.parentRunId}`}>
              Parent run
            </Link>
          ) : null}
          {children.map((c) => (
            <Link key={c.id} className="ml-3 underline" href={`/runs/${c.id}`}>
              {c.agent} ({c.status})
            </Link>
          ))}
        </div>
      ) : null}
      <h2 className="mt-6 mb-2 text-sm font-semibold">Step trace</h2>
      <div className="space-y-2">
        {steps.map((s) => (
          <div
            key={s.id}
            className={`rounded border border-l-4 border-zinc-200 bg-white px-3 py-2 ${STEP_COLOR[s.type] ?? ""}`}
          >
            <div className="flex items-center justify-between text-xs">
              <span>
                <span className="font-mono text-zinc-400">#{s.seq}</span> <span className="font-medium">{s.type}</span>{" "}
                {s.name ? <span className="text-zinc-600">{s.name}</span> : null}
              </span>
              <span className="tabular-nums text-zinc-500">
                {s.tokens ? `${s.tokens.toLocaleString()} tok · ` : ""}
                {s.costUsd ? `${fmtUsd(s.costUsd, 4)} · ` : ""}
                {s.ms ? `${s.ms} ms` : ""}
              </span>
            </div>
            <div className="mt-1">
              <JsonView value={s.data} summary="details" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
