import { getDb, resumeTemplates } from "@hh/db";
import { ensureTemplatePreview, syncTemplates } from "@hh/resume";
import Link from "next/link";
import { AutoRefresh } from "@/components/live";
import { StatusBadge } from "@/components/status-badge";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { PageHeader } from "@/components/ui/page";
import { DecideTemplate, DesignUpload } from "./client";

export const dynamic = "force-dynamic";

export default async function TemplatesPage() {
  await syncTemplates();
  const rows = (await getDb().select().from(resumeTemplates)).filter(
    (t) => t.kind !== "letter" && t.status !== "rejected",
  );
  const previews = await Promise.all(rows.map((t) => ensureTemplatePreview(t.name).catch(() => null)));
  return (
    <div>
      <AutoRefresh types={["template.proposed", "template.decided"]} />
      <PageHeader
        title="Template gallery"
        description="Four hand-built templates plus your own design, recreated by the Template Designer (A14)."
        actions={
          <Link href="/studio" className="text-sm underline">
            Back to Studio
          </Link>
        }
      />
      <Card className="mb-4">
        <CardContent>
          <DesignUpload />
        </CardContent>
      </Card>
      <div className="grid grid-cols-3 gap-4">
        {rows.map((t, i) => {
          const meta = t.meta as { label?: string; description?: string; similarity?: number };
          return (
            <Card key={t.id} data-testid={`template-${t.name}`}>
              {previews[i] ? (
                // biome-ignore lint/performance/noImgElement: artifact PNGs are served by our own API
                <img
                  src={`/api/artifacts/${previews[i]}`}
                  alt={`${t.name} preview`}
                  className="w-full border-b border-zinc-100"
                />
              ) : null}
              <CardContent className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{meta.label ?? t.name}</span>
                  <StatusBadge status={t.status} />
                  {t.atsSafe ? <Badge tone="good">ATS-safe</Badge> : <Badge tone="warn">not ATS-safe</Badge>}
                  {t.kind === "recreated" ? <Badge tone="info">my design</Badge> : null}
                </div>
                <p className="text-xs text-zinc-500">{meta.description}</p>
                {typeof meta.similarity === "number" ? (
                  <p className="text-xs">Similarity to your original: {(meta.similarity * 100).toFixed(1)}%</p>
                ) : null}
                {t.status === "proposed" ? <DecideTemplate name={t.name} /> : null}
              </CardContent>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
