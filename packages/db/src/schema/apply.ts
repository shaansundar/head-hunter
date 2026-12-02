import { index, integer, jsonb, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { id, timestamps, ts } from "./common";

/** A6 Researcher output, cached per company (SPEC §15). */
export const researchBriefs = pgTable(
  "research_briefs",
  {
    id: id(),
    companyId: text("company_id"),
    companyName: text("company_name").notNull(),
    postingId: text("posting_id"),
    brief: jsonb("brief").$type<Record<string, unknown>>().notNull(),
    sources: jsonb("sources").$type<{ url: string; title?: string | null }[]>().notNull().default([]),
    runId: text("run_id"),
    ...timestamps,
  },
  (t) => [index("research_company").on(t.companyId), index("research_company_name").on(t.companyName)],
);

/** One application per posting (idempotency key `apply:{postingId}`), from packaging to outcome (SPEC §6.3). */
export const applications = pgTable(
  "applications",
  {
    id: id(),
    postingId: text("posting_id").notNull(),
    matchId: text("match_id"),
    trackId: text("track_id"),
    status: text("status").notNull().default("draft"),
    /** adapter:greenhouse | agent | email | manual */
    method: text("method"),
    resumeDocumentId: text("resume_document_id"),
    resumeRevisionId: text("resume_revision_id"),
    resumeCompilationId: text("resume_compilation_id"),
    letterDocumentId: text("letter_document_id"),
    letterCompilationId: text("letter_compilation_id"),
    researchBriefId: text("research_brief_id"),
    answers: jsonb("answers").$type<unknown[]>().notNull().default([]),
    audit: jsonb("audit").$type<Record<string, unknown> | null>(),
    packageMeta: jsonb("package_meta").$type<Record<string, unknown>>().notNull().default({}),
    approvalId: text("approval_id"),
    accountRef: text("account_ref"),
    submittedAt: ts("submitted_at"),
    confirmedAt: ts("confirmed_at"),
    confirmation: jsonb("confirmation").$type<Record<string, unknown> | null>(),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    idempotencyKey: text("idempotency_key").notNull(),
    ...timestamps,
  },
  (t) => [uniqueIndex("applications_idem").on(t.idempotencyKey), index("applications_status").on(t.status)],
);

/** Application timeline and evidence (screenshots, confirmation pages, emails). */
export const applicationEvents = pgTable(
  "application_events",
  {
    id: id(),
    applicationId: text("application_id").notNull(),
    type: text("type").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    artifactIds: text("artifact_ids").array().notNull().default([]),
    at: ts("at").notNull().defaultNow(),
    ...timestamps,
  },
  (t) => [index("application_events_app").on(t.applicationId, t.at)],
);
