import { recordStyleEdit } from "@hh/db";
import {
  commitRevision,
  compileRevision,
  exportTypstZip,
  forkDiff,
  forkDocument,
  getDocument,
  headRevision,
  LockedError,
  ParseError,
  pushHunksToParent,
  rebaseDocument,
  restoreRevision,
  revertHunks,
  revisionAst,
  setDocumentLocked,
} from "@hh/resume";
import { z } from "zod";

export const runtime = "nodejs";

const Action = z.discriminatedUnion("action", [
  z.object({ action: z.literal("save"), contentMd: z.string(), message: z.string().optional() }),
  z.object({ action: z.literal("compile"), templateName: z.string().optional(), force: z.boolean().optional() }),
  z.object({ action: z.literal("fork"), kind: z.enum(["track", "job", "letter"]), title: z.string().min(1) }),
  z.object({ action: z.literal("push"), hunkIds: z.array(z.string()).min(1) }),
  z.object({ action: z.literal("revert"), hunkIds: z.array(z.string()).min(1) }),
  z.object({ action: z.literal("rebase"), choices: z.record(z.string(), z.enum(["ours", "theirs"])).optional() }),
  z.object({ action: z.literal("restore"), revisionId: z.string() }),
  z.object({ action: z.literal("lock"), locked: z.boolean() }),
]);

/** Resume Studio document actions. */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const parsed = Action.safeParse(await req.json());
  if (!parsed.success) return new Response(parsed.error.message, { status: 400 });
  const a = parsed.data;
  try {
    switch (a.action) {
      case "save": {
        const doc = await getDocument(id);
        const prev = doc?.headRevisionId ? await headRevision(id) : null;
        const rev = await commitRevision(
          id,
          { contentMd: a.contentMd },
          { author: "user", message: a.message ?? "edit" },
        );
        // Edits to agent drafts (job forks, letters) teach the style notes.
        if (doc && prev?.author.startsWith("agent:") && (doc.kind === "job" || doc.kind === "letter")) {
          await recordStyleEdit(doc.kind === "letter" ? "letter" : "resume", prev.contentMd, rev.contentMd);
        }
        return Response.json({ ok: true, revisionId: rev.id, contentMd: rev.contentMd });
      }
      case "compile": {
        const head = await headRevision(id);
        const c = await compileRevision(head.id, { templateName: a.templateName, force: a.force });
        return Response.json({ ok: c.status === "ok", compilation: c });
      }
      case "fork": {
        const { doc } = await forkDocument(id, { kind: a.kind, title: a.title });
        return Response.json({ ok: true, id: doc.id });
      }
      case "push": {
        const rev = await pushHunksToParent(id, a.hunkIds);
        return Response.json({ ok: true, parentRevisionId: rev.id });
      }
      case "revert": {
        const rev = await revertHunks(id, a.hunkIds);
        return Response.json({ ok: true, revisionId: rev.id, contentMd: rev.contentMd });
      }
      case "rebase": {
        const r = await rebaseDocument(id, a.choices);
        return Response.json({ ok: true, ...r });
      }
      case "restore": {
        const rev = await restoreRevision(id, a.revisionId);
        return Response.json({ ok: true, revisionId: rev.id, contentMd: rev.contentMd });
      }
      case "lock":
        await setDocumentLocked(id, a.locked);
        return Response.json({ ok: true });
    }
  } catch (e) {
    const status = e instanceof ParseError ? 422 : e instanceof LockedError ? 423 : 400;
    return new Response((e as Error).message, { status });
  }
}

/** GET ?export=rmd|zip, or the fork diff (default). */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const doc = await getDocument(id);
  if (!doc) return new Response("not found", { status: 404 });
  const exp = new URL(req.url).searchParams.get("export");
  const safeName = doc.title.replace(/[^\w.-]+/g, "_");
  if (exp === "rmd") {
    const head = await headRevision(id);
    return new Response(head.contentMd, {
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": `attachment; filename="${safeName}.rmd"`,
      },
    });
  }
  if (exp === "zip") {
    const head = await headRevision(id);
    const zip = await exportTypstZip(revisionAst(head), doc.templateName);
    return new Response(new Uint8Array(zip), {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${safeName}-typst.zip"`,
      },
    });
  }
  return Response.json(await forkDiff(id));
}
