import { createHash } from "node:crypto";
import {
  and,
  buildMasterProfile,
  compilations,
  desc,
  eq,
  getArtifact,
  getDb,
  profileImports,
  publish,
  recordEvent,
  resumeDocuments,
  resumeRevisions,
  resumeTemplates,
  sql,
  storeArtifact,
} from "@hh/db";
import { compileTypst, type LayoutParams } from "./compiler";
import { type FitCheck, fitDocument, pageBudgetFor } from "./fit";
import { lintPdf } from "./lint";
import { isLocked, ResumeAST } from "./rmd/ast";
import { applyHunks, diffAst, type Hunk } from "./rmd/diff";
import { profileToAst } from "./rmd/from-profile";
import { type Conflict, merge3, resolveConflicts } from "./rmd/merge";
import { type ParseIssue, parseRmdWithIds } from "./rmd/parse";
import { serializeRmd } from "./rmd/serialize";
import { astToTemplateData } from "./rmd/typst";
import { getTemplate, listTemplates, templateForAts, templateHash } from "./templates";
import { pdfToPngs } from "./visual";

export type ResumeDocument = typeof resumeDocuments.$inferSelect;
export type ResumeRevision = typeof resumeRevisions.$inferSelect;
export type Compilation = typeof compilations.$inferSelect;
export type DocKind = "master" | "track" | "job" | "letter";

export class ParseError extends Error {
  constructor(readonly issues: ParseIssue[]) {
    super(
      `RMD has errors: ${issues
        .filter((i) => i.severity === "error")
        .map((i) => `line ${i.line}: ${i.message}`)
        .join("; ")}`,
    );
  }
}

export class LockedError extends Error {}

/** Parses, assigns IDs and normalizes RMD. Throws ParseError on errors. */
export function normalizeRmd(src: string): { ast: ResumeAST; contentMd: string; issues: ParseIssue[] } {
  const { ast, issues } = parseRmdWithIds(src);
  if (issues.some((i) => i.severity === "error")) throw new ParseError(issues);
  return { ast, contentMd: serializeRmd(ast), issues };
}

export async function getDocument(id: string): Promise<ResumeDocument | null> {
  const [d] = await getDb().select().from(resumeDocuments).where(eq(resumeDocuments.id, id)).limit(1);
  return d ?? null;
}

export async function getRevision(id: string): Promise<ResumeRevision | null> {
  const [r] = await getDb().select().from(resumeRevisions).where(eq(resumeRevisions.id, id)).limit(1);
  return r ?? null;
}

export async function headRevision(docId: string): Promise<ResumeRevision> {
  const d = await getDocument(docId);
  if (!d?.headRevisionId) throw new Error(`document ${docId} has no revisions`);
  return (await getRevision(d.headRevisionId))!;
}

export function revisionAst(r: ResumeRevision): ResumeAST {
  return ResumeAST.parse(r.ast);
}

export async function listDocuments(kind?: DocKind): Promise<ResumeDocument[]> {
  return getDb()
    .select()
    .from(resumeDocuments)
    .where(kind ? eq(resumeDocuments.kind, kind) : undefined)
    .orderBy(resumeDocuments.kind, desc(resumeDocuments.updatedAt));
}

export async function createDocument(args: {
  kind: DocKind;
  title: string;
  contentMd?: string;
  ast?: ResumeAST;
  templateName?: string;
  pageBudget?: 1 | 2;
  parentId?: string | null;
  baseParentRevisionId?: string | null;
  trackId?: string | null;
  postingId?: string | null;
  author?: string;
  message?: string;
}): Promise<{ doc: ResumeDocument; revision: ResumeRevision }> {
  const { ast, contentMd } = args.ast
    ? { ast: ResumeAST.parse(args.ast), contentMd: serializeRmd(ResumeAST.parse(args.ast)) }
    : normalizeRmd(args.contentMd ?? "");
  const [doc] = await getDb()
    .insert(resumeDocuments)
    .values({
      kind: args.kind,
      title: args.title,
      parentId: args.parentId ?? null,
      baseParentRevisionId: args.baseParentRevisionId ?? null,
      trackId: args.trackId ?? null,
      postingId: args.postingId ?? null,
      templateName: args.templateName ?? ast.meta.template,
      pageBudget: args.pageBudget ?? ast.meta.page_budget,
    })
    .returning();
  const [rev] = await getDb()
    .insert(resumeRevisions)
    .values({ documentId: doc!.id, contentMd, ast, author: args.author ?? "user", message: args.message ?? "created" })
    .returning();
  const [updated] = await getDb()
    .update(resumeDocuments)
    .set({ headRevisionId: rev!.id })
    .where(eq(resumeDocuments.id, doc!.id))
    .returning();
  await recordEvent({ entity: { kind: "resume_document", id: doc!.id }, type: "created", data: { kind: args.kind } });
  await publish({ type: "resume.changed", documentId: doc!.id });
  return { doc: updated!, revision: rev! };
}

/** Locked items (`lock` attr) and locked documents cannot be changed by agents. */
export function assertNoLockedChanges(before: ResumeAST, after: ResumeAST): void {
  const hunks = diffAst(before, after);
  const beforeFlat = new Map<string, Record<string, string>>();
  for (const s of before.sections) {
    beforeFlat.set(s.id, s.attrs);
    for (const b of s.blocks) {
      if (b.type === "entry" || b.type === "paragraph") beforeFlat.set(b.id, b.attrs);
      const items = b.type === "entry" ? b.bullets : b.type === "bullets" ? b.items : [];
      for (const it of items) beforeFlat.set(it.id, it.attrs);
    }
  }
  for (const h of hunks) {
    const attrs = beforeFlat.get(h.nodeId);
    if (attrs && isLocked(attrs) && (h.op === "modify" || h.op === "remove")) {
      throw new LockedError(`"${h.nodeId}" is locked and cannot be changed by an agent`);
    }
  }
}

/** Appends a revision (revisions are never edited). Agents cannot touch locked documents or locked items. */
export async function commitRevision(
  docId: string,
  input: { contentMd?: string; ast?: ResumeAST },
  opts: { author?: string; message?: string } = {},
): Promise<ResumeRevision> {
  const doc = await getDocument(docId);
  if (!doc) throw new Error(`document ${docId} not found`);
  const author = opts.author ?? "user";
  const { ast, contentMd } = input.ast
    ? { ast: ResumeAST.parse(input.ast), contentMd: serializeRmd(ResumeAST.parse(input.ast)) }
    : normalizeRmd(input.contentMd ?? "");
  const head = doc.headRevisionId ? await getRevision(doc.headRevisionId) : null;
  if (author.startsWith("agent")) {
    if (doc.locked) throw new LockedError(`document "${doc.title}" is locked`);
    if (head) assertNoLockedChanges(revisionAst(head), ast);
  }
  if (head && head.contentMd === contentMd) return head;
  const [rev] = await getDb()
    .insert(resumeRevisions)
    .values({
      documentId: docId,
      parentRevisionId: head?.id ?? null,
      contentMd,
      ast,
      author,
      message: opts.message ?? "",
    })
    .returning();
  await getDb()
    .update(resumeDocuments)
    .set({
      headRevisionId: rev!.id,
      templateName: ast.meta.template || doc.templateName,
      pageBudget: ast.meta.page_budget,
      status: doc.status === "fit_failed" ? "active" : doc.status,
    })
    .where(eq(resumeDocuments.id, docId));
  await publish({ type: "resume.changed", documentId: docId, revisionId: rev!.id });
  return rev!;
}

export async function setDocumentLocked(docId: string, locked: boolean) {
  await getDb().update(resumeDocuments).set({ locked }).where(eq(resumeDocuments.id, docId));
}

export async function revisionHistory(docId: string): Promise<ResumeRevision[]> {
  return getDb()
    .select()
    .from(resumeRevisions)
    .where(eq(resumeRevisions.documentId, docId))
    .orderBy(desc(resumeRevisions.createdAt));
}

export async function restoreRevision(docId: string, revisionId: string): Promise<ResumeRevision> {
  const r = await getRevision(revisionId);
  if (!r || r.documentId !== docId) throw new Error("revision does not belong to this document");
  return commitRevision(
    docId,
    { contentMd: r.contentMd },
    { author: "user", message: `restored ${revisionId.slice(-6)}` },
  );
}

/** Forks a document (master → track master → job fork, or letter). */
export async function forkDocument(
  parentId: string,
  args: { kind: DocKind; title: string; trackId?: string | null; postingId?: string | null; templateName?: string },
): Promise<{ doc: ResumeDocument; revision: ResumeRevision }> {
  const parent = await getDocument(parentId);
  if (!parent) throw new Error(`parent ${parentId} not found`);
  const head = await headRevision(parentId);
  const ast = revisionAst(head);
  if (args.templateName) ast.meta.template = args.templateName;
  // A job resume is what gets sent: one page, whatever its (unlimited) track master says (ADR 011).
  if (args.kind === "job") ast.meta.page_budget = 1;
  return createDocument({
    kind: args.kind,
    title: args.title,
    ast,
    parentId,
    baseParentRevisionId: head.id,
    trackId: args.trackId ?? parent.trackId,
    postingId: args.postingId ?? null,
    templateName: args.templateName ?? parent.templateName,
    pageBudget: ast.meta.page_budget,
    author: "system",
    message: `forked from ${parent.title}`,
  });
}

/** Changes this fork made relative to the parent revision it was based on, and what the parent did since. */
export async function forkDiff(docId: string): Promise<{ ours: Hunk[]; theirs: Hunk[]; behind: boolean }> {
  const doc = await getDocument(docId);
  if (!doc?.parentId || !doc.baseParentRevisionId) return { ours: [], theirs: [], behind: false };
  const base = revisionAst((await getRevision(doc.baseParentRevisionId))!);
  const ours = revisionAst(await headRevision(docId));
  const parentHead = await headRevision(doc.parentId);
  return {
    ours: diffAst(base, ours),
    theirs: diffAst(base, revisionAst(parentHead)),
    behind: parentHead.id !== doc.baseParentRevisionId,
  };
}

/** Diff between any two revisions (for history and the diff view). */
export async function diffRevisions(fromId: string, toId: string): Promise<Hunk[]> {
  const [a, b] = await Promise.all([getRevision(fromId), getRevision(toId)]);
  if (!a || !b) throw new Error("revision not found");
  return diffAst(revisionAst(a), revisionAst(b));
}

/** Pushes selected hunks of a fork up to its parent (job fork → track master → master). */
export async function pushHunksToParent(docId: string, hunkIds: string[]): Promise<ResumeRevision> {
  const doc = await getDocument(docId);
  if (!doc?.parentId) throw new Error("document has no parent");
  const { ours } = await forkDiff(docId);
  const chosen = ours.filter((h) => hunkIds.includes(h.id) && h.kind !== "meta");
  if (!chosen.length) throw new Error("no matching hunks");
  const parentHead = await headRevision(doc.parentId);
  const next = applyHunks(revisionAst(parentHead), chosen);
  const rev = await commitRevision(
    doc.parentId,
    { ast: next },
    { author: "merge", message: `pushed ${chosen.length} change(s) from ${doc.title}` },
  );
  await recordEvent({
    entity: { kind: "resume_document", id: doc.parentId },
    type: "push_from_child",
    data: { from: docId, hunks: hunkIds },
  });
  return rev;
}

/**
 * Rebases a fork onto its parent's head (3-way merge by ID). Without `choices`, returns conflicts for preview
 * and commits only when there are none. With `choices`, resolves and commits.
 */
export async function rebaseDocument(
  docId: string,
  choices?: Record<string, "ours" | "theirs">,
): Promise<{ committed: boolean; conflicts: Conflict[]; preview: string; revision?: ResumeRevision }> {
  const doc = await getDocument(docId);
  if (!doc?.parentId || !doc.baseParentRevisionId) throw new Error("document is not a fork");
  const base = revisionAst((await getRevision(doc.baseParentRevisionId))!);
  const ours = revisionAst(await headRevision(docId));
  const parentHead = await headRevision(doc.parentId);
  const merged = merge3(base, ours, revisionAst(parentHead));
  const resolved = choices ? resolveConflicts(merged.ast, merged.conflicts, choices) : merged.ast;
  if (merged.conflicts.length && !choices) {
    return { committed: false, conflicts: merged.conflicts, preview: serializeRmd(resolved) };
  }
  const revision = await commitRevision(
    docId,
    { ast: resolved },
    { author: "merge", message: `rebased onto ${parentHead.id.slice(-6)}` },
  );
  await getDb()
    .update(resumeDocuments)
    .set({ baseParentRevisionId: parentHead.id })
    .where(eq(resumeDocuments.id, docId));
  return { committed: true, conflicts: merged.conflicts, preview: revision.contentMd, revision };
}

/** Bumped when the fit ladder's rules change (ADR 011: readability floors, no limit for masters). */
const FIT_RULES = 2;

export function paramsHash(o: unknown): string {
  return createHash("sha1").update(JSON.stringify(o)).digest("hex").slice(0, 16);
}

/**
 * Compiles a revision with auto-fit and ATS lint, content-addressed and cached by (revision, template, params).
 * A fit failure never produces a published PDF (status fit_failed, no pdf artifact).
 */
export async function compileRevision(
  revisionId: string,
  opts: {
    templateName?: string;
    atsType?: string | null;
    autofit?: boolean;
    params?: LayoutParams;
    keywords?: string[];
    trim?: (ast: ResumeAST, check: FitCheck) => Promise<ResumeAST | null>;
    force?: boolean;
    png?: boolean;
  } = {},
): Promise<Compilation> {
  const rev = await getRevision(revisionId);
  if (!rev) throw new Error(`revision ${revisionId} not found`);
  const ast = revisionAst(rev);
  const doc = await getDocument(rev.documentId);
  const pageBudget = pageBudgetFor(doc?.kind, ast.meta.page_budget);
  const templateName = templateForAts(opts.templateName ?? ast.meta.template, opts.atsType);
  const template = getTemplate(templateName);
  const key = {
    autofit: opts.autofit !== false,
    params: opts.params ?? {},
    keywords: opts.keywords ?? [],
    trim: !!opts.trim,
    pageBudget,
    // A changed template or fit rule must not return a cached layout made under the old one.
    template: templateHash(template),
    fit: FIT_RULES,
  };
  const hash = paramsHash(key);
  if (!opts.force) {
    const [hit] = await getDb()
      .select()
      .from(compilations)
      .where(
        and(
          eq(compilations.revisionId, revisionId),
          eq(compilations.templateName, templateName),
          eq(compilations.paramsHash, hash),
        ),
      )
      .limit(1);
    if (hit) return hit;
  }
  const t0 = Date.now();
  let row: typeof compilations.$inferInsert;
  try {
    if (opts.autofit === false) {
      const r = await compileTypst({
        template,
        data: astToTemplateData(ast),
        params: opts.params,
        formats: opts.png ? ["png"] : [],
      });
      const pdf = await storeArtifact(r.pdf, {
        kind: "resume_pdf",
        mime: "application/pdf",
        meta: { revisionId, templateName },
      });
      const lint = await lintPdf(r.pdf, ast, { keywords: opts.keywords });
      row = {
        revisionId,
        templateName,
        params: key,
        paramsHash: hash,
        status: "ok",
        pages: r.pages,
        lintReport: lint,
        pdfArtifactId: pdf.id,
        ms: Date.now() - t0,
      };
    } else {
      const out = await fitDocument({
        ast,
        template,
        pageBudget,
        trim: opts.trim,
        baseParams: opts.params,
      });
      if (out.status === "ok" && out.result) {
        const lint = await lintPdf(out.result.pdf, out.ast, { keywords: opts.keywords });
        const pdf = await storeArtifact(out.result.pdf, {
          kind: "resume_pdf",
          mime: "application/pdf",
          meta: { revisionId, templateName, params: out.report.params },
        });
        let pngIds: string[] = [];
        if (opts.png) {
          const r = await compileTypst({
            template,
            data: astToTemplateData(out.ast),
            params: out.report.params,
            formats: ["png"],
          });
          pngIds = await Promise.all(
            (r.png ?? []).map(async (p) => (await storeArtifact(p, { kind: "resume_png", mime: "image/png" })).id),
          );
        }
        row = {
          revisionId,
          templateName,
          params: { ...key, fitted: out.report.params },
          paramsHash: hash,
          status: "ok",
          pages: out.report.pages,
          fitReport: out.report,
          lintReport: lint,
          pdfArtifactId: pdf.id,
          pngArtifactIds: pngIds,
          fittedAst: out.report.trimmed ? out.ast : null,
          ms: Date.now() - t0,
        };
      } else {
        row = {
          revisionId,
          templateName,
          params: key,
          paramsHash: hash,
          status: "fit_failed",
          pages: out.report.pages,
          fitReport: out.report,
          pdfArtifactId: null,
          ms: Date.now() - t0,
        };
        await getDb()
          .update(resumeDocuments)
          .set({ status: "fit_failed" })
          .where(eq(resumeDocuments.id, rev.documentId));
      }
    }
  } catch (e) {
    row = {
      revisionId,
      templateName,
      params: key,
      paramsHash: hash,
      status: "error",
      error: (e as Error).message,
      ms: Date.now() - t0,
    };
  }
  const [saved] = await getDb()
    .insert(compilations)
    .values(row)
    .onConflictDoUpdate({
      target: [compilations.revisionId, compilations.templateName, compilations.paramsHash],
      set: { ...row, updatedAt: new Date() },
    })
    .returning();
  if (saved!.status === "ok") {
    // A later successful fit clears an earlier fit_failed mark on the document.
    await getDb()
      .update(resumeDocuments)
      .set({ status: "active" })
      .where(and(eq(resumeDocuments.id, rev.documentId), eq(resumeDocuments.status, "fit_failed")));
  }
  await publish({ type: "resume.compiled", revisionId, status: saved!.status });
  return saved!;
}

export async function getCompilation(id: string): Promise<Compilation | null> {
  const [c] = await getDb().select().from(compilations).where(eq(compilations.id, id)).limit(1);
  return c ?? null;
}

export async function compilationPdf(id: string): Promise<Buffer | null> {
  const c = await getCompilation(id);
  if (!c?.pdfArtifactId) return null;
  const a = await getArtifact(c.pdfArtifactId);
  if (!a) return null;
  const fs = await import("node:fs");
  return fs.readFileSync(a.path);
}

/** Registers bundled and recreated templates in resume_templates. */
export async function syncTemplates(): Promise<void> {
  for (const t of listTemplates()) {
    const hash = templateHash(t);
    const meta = { label: t.label, description: t.description, defaults: t.defaults, hash };
    await getDb()
      .insert(resumeTemplates)
      .values({
        name: t.name,
        kind: t.kind,
        path: t.dir,
        atsSafe: t.atsSafe,
        status: t.kind === "recreated" ? "proposed" : "active",
        meta,
      })
      .onConflictDoUpdate({
        target: resumeTemplates.name,
        set: {
          path: t.dir,
          atsSafe: t.atsSafe,
          meta,
          // The gallery preview is redrawn when the template's files change.
          previewArtifactId: sql`case when ${resumeTemplates.meta}->>'hash' = ${hash} then ${resumeTemplates.previewArtifactId} else null end`,
        },
      });
  }
}

/**
 * The master document: created once from the latest A1 import draft (Phase 2) or, failing that, from the
 * MasterProfile view. Returns the existing master if there is one.
 */
export async function ensureMasterDocument(): Promise<ResumeDocument> {
  const [existing] = await getDb().select().from(resumeDocuments).where(eq(resumeDocuments.kind, "master")).limit(1);
  if (existing) return existing;
  const [imp] = await getDb()
    .select()
    .from(profileImports)
    .where(eq(profileImports.status, "done"))
    .orderBy(desc(profileImports.createdAt))
    .limit(10);
  const draft = imp?.rmdDraft;
  const { doc } = draft
    ? await createDocument({
        kind: "master",
        title: "Master resume",
        contentMd: draft,
        author: "import",
        message: "from resume import",
      })
    : await createDocument({
        kind: "master",
        title: "Master resume",
        ast: profileToAst(await buildMasterProfile()),
        author: "system",
        message: "from profile",
      });
  return doc;
}

/** Rejects fork changes per hunk: reverts the chosen nodes to the base parent revision. */
export async function revertHunks(docId: string, hunkIds: string[]): Promise<ResumeRevision> {
  const doc = await getDocument(docId);
  if (!doc?.baseParentRevisionId) throw new Error("document is not a fork");
  const base = revisionAst((await getRevision(doc.baseParentRevisionId))!);
  const head = revisionAst(await headRevision(docId));
  const nodeIds = new Set(
    diffAst(base, head)
      .filter((h) => hunkIds.includes(h.id))
      .map((h) => h.nodeId),
  );
  const inverse = diffAst(head, base).filter((h) => nodeIds.has(h.nodeId));
  return commitRevision(
    docId,
    { ast: applyHunks(head, inverse) },
    { author: "user", message: `rejected ${hunkIds.length} change(s)` },
  );
}

/** Renders a gallery preview (the sample resume) for a template, once, as a content-addressed PNG. */
export async function ensureTemplatePreview(name: string): Promise<string | null> {
  const [row] = await getDb().select().from(resumeTemplates).where(eq(resumeTemplates.name, name)).limit(1);
  if (row?.previewArtifactId) return row.previewArtifactId;
  const fsMod = await import("node:fs");
  const pathMod = await import("node:path");
  const { RESUME_PKG_DIR } = await import("./templates");
  const sample = fsMod.readFileSync(pathMod.join(RESUME_PKG_DIR, "fixtures", "sample.rmd"), "utf8");
  const { ast } = normalizeRmd(sample);
  const t = getTemplate(name);
  if (t.kind === "letter") return null;
  const r = await compileTypst({ template: t, data: astToTemplateData(ast) });
  const [png] = await pdfToPngs(r.pdf, { maxPages: 1, width: 600 });
  if (!png) return null;
  const a = await storeArtifact(png, { kind: "template_preview", mime: "image/png", meta: { template: name } });
  await getDb().update(resumeTemplates).set({ previewArtifactId: a.id }).where(eq(resumeTemplates.name, name));
  return a.id;
}
