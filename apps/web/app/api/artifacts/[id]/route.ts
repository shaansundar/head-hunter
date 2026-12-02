import fs from "node:fs";
import { getArtifact } from "@hh/db";

export const runtime = "nodejs";

/** Serves an immutable artifact (PDFs, screenshots) from ~/.headhunter/artifacts. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const a = await getArtifact(id);
  if (!a || !fs.existsSync(a.path)) return new Response("not found", { status: 404 });
  const download = new URL(req.url).searchParams.get("download");
  const name = String((a.meta as { filename?: string }).filename ?? `${a.kind}-${a.sha256.slice(0, 8)}`);
  return new Response(new Uint8Array(fs.readFileSync(a.path)), {
    headers: {
      "Content-Type": a.mime,
      "Cache-Control": "private, max-age=31536000, immutable",
      ...(download
        ? {
            "Content-Disposition": `attachment; filename="${name}${a.mime === "application/pdf" && !name.endsWith(".pdf") ? ".pdf" : ""}"`,
          }
        : {}),
    },
  });
}
