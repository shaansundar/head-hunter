import { boolean, index, integer, jsonb, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { id, timestamps } from "./common";

export const resumeTemplates = pgTable("resume_templates", {
  id: id(),
  name: text("name").notNull().unique(),
  /** gallery | recreated | custom | letter */
  kind: text("kind").notNull(),
  path: text("path").notNull(),
  atsSafe: boolean("ats_safe").notNull().default(false),
  previewArtifactId: text("preview_artifact_id"),
  /** active | proposed | rejected */
  status: text("status").notNull().default("active"),
  meta: jsonb("meta").$type<Record<string, unknown>>().notNull().default({}),
  ...timestamps,
});

export const resumeDocuments = pgTable(
  "resume_documents",
  {
    id: id(),
    /** master | track | job | letter */
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    parentId: text("parent_id"),
    trackId: text("track_id"),
    postingId: text("posting_id"),
    templateName: text("template_name").notNull().default("ats-plain"),
    headRevisionId: text("head_revision_id"),
    /** The parent's revision this fork was based on (for diffs and rebase). */
    baseParentRevisionId: text("base_parent_revision_id"),
    pageBudget: integer("page_budget").notNull().default(1),
    locked: boolean("locked").notNull().default(false),
    /** active | fit_failed | frozen | archived */
    status: text("status").notNull().default("active"),
    ...timestamps,
  },
  (t) => [index("resume_docs_kind").on(t.kind), index("resume_docs_parent").on(t.parentId)],
);

/** Append-only: rows are never updated or deleted. */
export const resumeRevisions = pgTable(
  "resume_revisions",
  {
    id: id(),
    documentId: text("document_id").notNull(),
    parentRevisionId: text("parent_revision_id"),
    contentMd: text("content_md").notNull(),
    ast: jsonb("ast").notNull(),
    /** user | agent:tailor | merge | import | system */
    author: text("author").notNull(),
    message: text("message").notNull().default(""),
    ...timestamps,
  },
  (t) => [index("resume_revs_doc").on(t.documentId, t.createdAt)],
);

export const compilations = pgTable(
  "compilations",
  {
    id: id(),
    revisionId: text("revision_id").notNull(),
    templateName: text("template_name").notNull(),
    params: jsonb("params").$type<Record<string, unknown>>().notNull().default({}),
    paramsHash: text("params_hash").notNull(),
    /** ok | fit_failed | error */
    status: text("status").notNull(),
    pages: integer("pages"),
    fitReport: jsonb("fit_report"),
    lintReport: jsonb("lint_report"),
    pdfArtifactId: text("pdf_artifact_id"),
    pngArtifactIds: text("png_artifact_ids").array().notNull().default([]),
    /** The AST actually compiled (differs from the revision when the fitter trimmed). */
    fittedAst: jsonb("fitted_ast"),
    error: text("error"),
    ms: integer("ms").notNull().default(0),
    ...timestamps,
  },
  (t) => [uniqueIndex("compilations_key").on(t.revisionId, t.templateName, t.paramsHash)],
);
