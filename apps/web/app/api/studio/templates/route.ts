import fs from "node:fs";
import path from "node:path";
import { dataPaths } from "@hh/core";
import { enqueue, eq, getDb, publish, resumeTemplates, storeArtifact } from "@hh/db";
import { z } from "zod";

export const runtime = "nodejs";

/** Upload a designed resume PDF to recreate (A14 runs in the worker). */
export async function POST(req: Request) {
  const ct = req.headers.get("content-type") ?? "";
  if (ct.includes("multipart/form-data")) {
    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File) || !file.name.toLowerCase().endsWith(".pdf"))
      return new Response("upload a PDF", { status: 400 });
    const art = await storeArtifact(Buffer.from(await file.arrayBuffer()), {
      kind: "design_upload",
      mime: "application/pdf",
      meta: { filename: file.name },
    });
    const name = String(form.get("name") ?? "").trim() || undefined;
    const jobId = await enqueue("agent.run", {
      agent: "template_designer",
      input: { designArtifactId: art.id, name },
      entityRef: { kind: "artifact", id: art.id },
    });
    return Response.json({ ok: true, artifactId: art.id, jobId });
  }
  // Approve or reject a proposed (recreated) template.
  const body = z.object({ name: z.string(), approve: z.boolean() }).parse(await req.json());
  await getDb()
    .update(resumeTemplates)
    .set({ status: body.approve ? "active" : "rejected" })
    .where(eq(resumeTemplates.name, body.name));
  if (!body.approve) {
    const root = path.join(dataPaths.root(), "templates");
    const dir = path.join(root, body.name);
    if (dir.startsWith(root + path.sep) && fs.existsSync(dir)) fs.renameSync(dir, `${dir}.rejected-${Date.now()}`);
  }
  await publish({ type: "template.decided", name: body.name, approve: body.approve });
  return Response.json({ ok: true });
}
