import { ensureMasterDocument, syncTemplates } from "@hh/resume";

export const runtime = "nodejs";

/** Creates the master document from the latest import draft (or the profile) if it does not exist yet. */
export async function POST() {
  await syncTemplates();
  const doc = await ensureMasterDocument();
  return Response.json({ ok: true, id: doc.id });
}
