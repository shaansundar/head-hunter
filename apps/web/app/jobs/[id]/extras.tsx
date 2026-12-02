import type { Answer } from "@hh/core";
import { applications, eq, getDb, humanTasks, inArray, listApplicationEvents, researchBriefs } from "@hh/db";
import Link from "next/link";
import { StatusBadge } from "@/components/status-badge";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { fmtAgo } from "@/lib/utils";
import { BuildPackageButton } from "./package-button";

interface Brief {
  company?: { oneLiner?: string };
  roleAngle?: string;
  talkingPoints?: string[];
  risks?: string[];
  remoteForIndia?: string | null;
  sources?: { url: string; title?: string | null }[];
}

async function pdfOf(compilationId: string | null) {
  if (!compilationId) return null;
  const { getCompilation } = await import("@hh/resume");
  return (await getCompilation(compilationId))?.pdfArtifactId ?? null;
}

/**
 * Job-detail sections added by later phases. Phase 7: the application package (research brief, tailored resume and
 * letter, answer set, audit), plus "Build package" for matches without one.
 */
export async function JobExtras({ postingId, matchIds }: { postingId: string; matchIds: string[] }) {
  const [app] = await getDb().select().from(applications).where(eq(applications.postingId, postingId)).limit(1);
  if (!app) {
    return matchIds.length ? (
      <Card>
        <CardHeader>
          <CardTitle>Application package</CardTitle>
        </CardHeader>
        <CardContent className="flex items-center justify-between text-sm text-zinc-600">
          <span>No package yet. Tier A builds automatically; build one now for this match.</span>
          <BuildPackageButton matchId={matchIds[0]!} />
        </CardContent>
      </Card>
    ) : null;
  }
  const [brief] = app.researchBriefId
    ? await getDb().select().from(researchBriefs).where(eq(researchBriefs.id, app.researchBriefId)).limit(1)
    : [];
  const b = (brief?.brief ?? null) as Brief | null;
  const answers = (app.answers ?? []) as Answer[];
  const audit = app.audit as {
    verdict?: string;
    summary?: string;
    claims?: { nodeId: string | null; text: string; issue: string | null; severity: string; note: string | null }[];
  } | null;
  const tasks = answers.some((a) => a.humanTaskId)
    ? await getDb()
        .select()
        .from(humanTasks)
        .where(inArray(humanTasks.id, answers.map((a) => a.humanTaskId).filter(Boolean) as string[]))
    : [];
  const [resumePdf, letterPdf, events] = await Promise.all([
    pdfOf(app.resumeCompilationId),
    pdfOf(app.letterCompilationId),
    listApplicationEvents(app.id),
  ]);
  const { getArtifact } = await import("@hh/db");
  const evidence: { artifactId: string; label: string; at: Date }[] = [];
  for (const e of events) {
    for (const id of e.artifactIds) {
      const a = await getArtifact(id);
      if (a?.mime === "image/png")
        evidence.push({
          artifactId: id,
          label: String((a.meta as { label?: string } | null)?.label ?? e.type),
          at: e.at,
        });
    }
  }
  const confirmation = app.confirmation as Record<string, unknown> | null;
  const submittedValues =
    (events.find((e) => e.type === "submitted" || e.type === "dry_run")?.data as { values?: unknown } | undefined)
      ?.values ?? null;
  const meta = app.packageMeta as {
    tailor?: { changes?: string; missingKeywords?: string[] } | null;
    letterNeeded?: boolean;
  };
  return (
    <Card data-testid="package">
      <CardHeader>
        <CardTitle>Application package</CardTitle>
        <div className="flex items-center gap-2">
          <StatusBadge status={app.status} />
          {app.status === "needs_human" && app.matchId ? (
            <BuildPackageButton matchId={app.matchId} label="Rebuild" />
          ) : null}
        </div>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {app.lastError ? <p className="text-amber-800">Needs you: {app.lastError.replace(/_/g, " ")}</p> : null}
        <div className="flex flex-wrap gap-3">
          {resumePdf ? (
            <a
              className="underline"
              href={`/api/artifacts/${resumePdf}`}
              target="_blank"
              rel="noreferrer"
              data-testid="package-resume"
            >
              Tailored resume (PDF)
            </a>
          ) : null}
          {app.resumeDocumentId ? (
            <Link className="underline" href={`/studio?doc=${app.resumeDocumentId}`}>
              Open the job fork and its diff in Studio
            </Link>
          ) : null}
          {letterPdf ? (
            <a className="underline" href={`/api/artifacts/${letterPdf}`} target="_blank" rel="noreferrer">
              Cover letter (PDF)
            </a>
          ) : null}
          {app.letterDocumentId ? (
            <Link className="underline" href={`/studio?doc=${app.letterDocumentId}`}>
              Edit the letter
            </Link>
          ) : null}
        </div>
        {meta.tailor?.changes ? (
          <div>
            <div className="text-xs font-medium text-zinc-500">What the Tailor changed</div>
            <p className="whitespace-pre-wrap">{meta.tailor.changes}</p>
            {meta.tailor.missingKeywords?.length ? (
              <p className="text-xs text-zinc-500">
                Left out (no supporting fact): {meta.tailor.missingKeywords.join(", ")}
              </p>
            ) : null}
          </div>
        ) : null}
        {audit ? (
          <div data-testid="package-audit">
            <div className="flex items-center gap-2 text-xs font-medium text-zinc-500">
              Truth audit <Badge tone={audit.verdict === "pass" ? "good" : "bad"}>{audit.verdict}</Badge>
            </div>
            <p className="text-xs text-zinc-600">{audit.summary}</p>
            {audit.claims
              ?.filter((c) => c.severity !== "low")
              .map((c) => (
                <p key={`${c.nodeId}-${c.text}`} className="text-xs text-red-700">
                  {c.issue}: “{c.text.slice(0, 140)}” {c.note ? `· ${c.note}` : ""}
                </p>
              ))}
          </div>
        ) : null}
        {answers.length ? (
          <div>
            <div className="mb-1 text-xs font-medium text-zinc-500">
              Form answers ({answers.filter((a) => a.status === "ready").length}/{answers.length} ready)
            </div>
            <table className="w-full text-xs" data-testid="package-answers">
              <tbody>
                {answers.map((a) => (
                  <tr key={a.key} className="border-b border-zinc-100 last:border-0 align-top">
                    <td className="max-w-72 py-1 pr-2">{a.label}</td>
                    <td className="py-1 pr-2">
                      {a.type === "file"
                        ? a.value
                          ? "attached"
                          : "—"
                        : (a.display ?? (Array.isArray(a.value) ? a.value.join(", ") : String(a.value ?? "—")))}
                    </td>
                    <td className="py-1 pr-2 text-zinc-500">{a.source}</td>
                    <td className="py-1 text-right">
                      {a.status === "needs_user" ? (
                        <Link href="/inbox">
                          <Badge tone="warn">
                            {tasks.find((t) => t.id === a.humanTaskId)?.status === "resolved"
                              ? "answered"
                              : "needs you"}
                          </Badge>
                        </Link>
                      ) : (
                        <Badge tone={a.status === "ready" ? "good" : "neutral"}>{a.status}</Badge>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        {b ? (
          <div data-testid="package-research">
            <div className="text-xs font-medium text-zinc-500">Research</div>
            <p>{b.company?.oneLiner}</p>
            {b.roleAngle ? <p className="text-xs text-zinc-600">{b.roleAngle}</p> : null}
            {b.talkingPoints?.length ? (
              <ul className="list-disc pl-5 text-xs text-zinc-600">
                {b.talkingPoints.map((t) => (
                  <li key={t}>{t}</li>
                ))}
              </ul>
            ) : null}
            {b.remoteForIndia ? <p className="text-xs text-zinc-600">Remote for India: {b.remoteForIndia}</p> : null}
            {b.risks?.length ? <p className="text-xs text-amber-800">Risks: {b.risks.join("; ")}</p> : null}
          </div>
        ) : null}
        {evidence.length ? (
          <div data-testid="evidence">
            <div className="mb-1 text-xs font-medium text-zinc-500">Evidence</div>
            {confirmation ? (
              <p className="mb-2 text-xs text-zinc-600">
                Confirmed by {String(confirmation.level ?? "form")}
                {confirmation.url ? (
                  <>
                    {" "}
                    ·{" "}
                    <a className="underline" href={String(confirmation.url)} target="_blank" rel="noreferrer">
                      final page
                    </a>
                  </>
                ) : null}
                {confirmation.gmailId ? ` · confirmation email "${String(confirmation.subject ?? "")}"` : null}
              </p>
            ) : null}
            <div className="grid grid-cols-3 gap-2">
              {evidence.map((e) => (
                <a
                  key={e.artifactId}
                  href={`/api/artifacts/${e.artifactId}`}
                  target="_blank"
                  rel="noreferrer"
                  className="block rounded border border-zinc-200 p-1 text-[11px] text-zinc-500"
                >
                  {/* biome-ignore lint/performance/noImgElement: evidence screenshots are served as artifacts */}
                  <img
                    src={`/api/artifacts/${e.artifactId}`}
                    alt={e.label}
                    className="mb-1 max-h-40 w-full object-cover object-top"
                  />
                  {e.label} · {fmtAgo(e.at)}
                </a>
              ))}
            </div>
            {submittedValues ? (
              <details className="mt-2 text-xs">
                <summary className="cursor-pointer text-zinc-500">Form values as submitted</summary>
                <pre className="mt-1 overflow-auto rounded bg-zinc-50 p-2">
                  {JSON.stringify(submittedValues, null, 2)}
                </pre>
              </details>
            ) : null}
          </div>
        ) : null}
        {events.length ? (
          <div className="text-xs text-zinc-500">
            {events.slice(0, 12).map((e) => (
              <div key={e.id}>
                {fmtAgo(e.at)} · {e.type}
                {typeof e.data.reason === "string" ? ` · ${e.data.reason}` : ""}
              </div>
            ))}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
