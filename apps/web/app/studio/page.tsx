import fs from "node:fs";
import path from "node:path";
import { compilations, desc, eq, getDb, listFacts } from "@hh/db";
import { getDocument, headRevision, listDocuments, listTemplates, revisionHistory, syncTemplates } from "@hh/resume";
import Link from "next/link";
import { AutoRefresh } from "@/components/live";
import { StatusBadge } from "@/components/status-badge";
import { Studio } from "@/components/studio/studio";
import { Empty, PageHeader } from "@/components/ui/page";
import { cn } from "@/lib/utils";
import { CreateMaster } from "./create-master";

export const dynamic = "force-dynamic";

export default async function StudioPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const sp = await searchParams;
  await syncTemplates();
  const docs = await listDocuments();
  if (docs.length === 0) {
    return (
      <div>
        <PageHeader title="Resume Studio" description="Edit in Markdown, compile with Typst, never break the layout." />
        <Empty>
          No resume documents yet. <CreateMaster />
        </Empty>
      </div>
    );
  }
  const selected = (sp.doc && docs.find((d) => d.id === sp.doc)) || docs.find((d) => d.kind === "master") || docs[0]!;
  const head = await headRevision(selected.id);
  const parent = selected.parentId ? await getDocument(selected.parentId) : null;
  const [revs, facts, lastCompile] = await Promise.all([
    revisionHistory(selected.id),
    listFacts(),
    getDb()
      .select()
      .from(compilations)
      .where(eq(compilations.revisionId, head.id))
      .orderBy(desc(compilations.updatedAt))
      .limit(1),
  ]);
  const templates = listTemplates().filter((t) =>
    selected.kind === "letter" ? t.kind === "letter" : t.kind !== "letter",
  );
  const templateSource = Object.fromEntries(
    templates.map((t) => [
      t.name,
      fs.existsSync(path.join(t.dir, "main.typ")) ? fs.readFileSync(path.join(t.dir, "main.typ"), "utf8") : "",
    ]),
  );
  const lc = lastCompile[0];
  return (
    <div>
      <AutoRefresh types={["resume.compiled"]} />
      <PageHeader
        title="Resume Studio"
        description="Markdown on the left, live Typst preview on the right. Fit checks run on every keystroke."
        actions={
          <Link href="/studio/templates" className="text-sm underline">
            Template gallery
          </Link>
        }
      />
      <div className="mb-3 flex flex-wrap gap-1.5 text-xs">
        {docs.map((d) => (
          <Link
            key={d.id}
            href={`/studio?doc=${d.id}`}
            className={cn(
              "flex items-center gap-1.5 rounded-md border px-2 py-1",
              d.id === selected.id
                ? "border-zinc-900 bg-white font-medium"
                : "border-zinc-200 text-zinc-600 hover:bg-white",
            )}
          >
            <span className="text-[10px] uppercase text-zinc-400">{d.kind}</span> {d.title}
            {d.status !== "active" ? <StatusBadge status={d.status} /> : null}
          </Link>
        ))}
      </div>
      <Studio
        key={selected.id}
        doc={{
          id: selected.id,
          kind: selected.kind,
          title: selected.title,
          templateName: selected.templateName,
          pageBudget: selected.pageBudget,
          locked: selected.locked,
          status: selected.status,
          parentTitle: parent?.title ?? null,
          parentId: parent?.id ?? null,
        }}
        contentMd={head.contentMd}
        templates={templates.map((t) => ({ name: t.name, label: t.label, atsSafe: t.atsSafe, kind: t.kind }))}
        facts={facts.map((f) => ({ ref: f.ref, subject: f.subject, kind: f.kind }))}
        revisions={revs.map((r) => ({
          id: r.id,
          author: r.author,
          message: r.message,
          createdAt: r.createdAt.toISOString(),
        }))}
        lastCompile={
          lc
            ? {
                id: lc.id,
                status: lc.status,
                pdfArtifactId: lc.pdfArtifactId,
                pages: lc.pages,
                lint: lc.lintReport as never,
                fitStatus: (lc.fitReport as { status?: string } | null)?.status ?? null,
              }
            : null
        }
        templateSource={templateSource}
      />
    </div>
  );
}
