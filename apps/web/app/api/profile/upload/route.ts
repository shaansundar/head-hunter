import { attachResume, enqueue, getDb, getQuestionnaire, profileImports, storeArtifact } from "@hh/db";

const ALLOWED: Record<string, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  txt: "text/plain",
  md: "text/plain",
};

/** Resume upload: stored as an artifact, then A1 runs in the worker (`profile.import`). */
export async function POST(req: Request) {
  const form = await req.formData();
  const file = form.get("file");
  // Question 1 of the profile questionnaire (ADR 007): extract only; the questionnaire writes the facts.
  const questionnaireId = form.get("questionnaire");
  const q = typeof questionnaireId === "string" && questionnaireId ? await getQuestionnaire(questionnaireId) : null;
  if (questionnaireId && q?.status !== "active") return new Response("questionnaire not active", { status: 409 });
  if (!(file instanceof File)) return new Response("no file", { status: 400 });
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  const mime = ALLOWED[ext];
  if (!mime) return new Response("upload a PDF, DOCX or TXT resume", { status: 400 });
  if (file.size > 10 * 1024 * 1024) return new Response("file too large (10 MB max)", { status: 400 });
  const art = await storeArtifact(Buffer.from(await file.arrayBuffer()), {
    kind: "resume_upload",
    mime,
    meta: { filename: file.name },
  });
  const [imp] = await getDb()
    .insert(profileImports)
    .values({ source: "resume", artifactId: art.id, filename: file.name, status: "queued" })
    .returning();
  if (q) {
    await attachResume(q.id, imp!.id, file.name);
    await enqueue("profile.import", { importId: imp!.id, questionnaireId: q.id, source: "resume" });
  } else await enqueue("profile.import", { importId: imp!.id });
  return Response.json({ ok: true, importId: imp!.id, artifactId: art.id });
}
