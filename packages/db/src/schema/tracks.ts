import { index, jsonb, pgTable, text } from "drizzle-orm/pg-core";
import { id, timestamps } from "./common";

export const tracks = pgTable(
  "tracks",
  {
    id: id(),
    title: text("title").notNull(),
    family: text("family").notNull(),
    seniority: text("seniority").notNull(),
    /** proposed | active | paused | retired | rejected */
    status: text("status").notNull().default("proposed"),
    hypothesis: jsonb("hypothesis").$type<Record<string, unknown>>().notNull(),
    search: jsonb("search")
      .$type<{ titles: string[]; keywords: string[]; exclude: string[]; seniorityTerms: string[] }>()
      .notNull(),
    resumeDocumentId: text("resume_document_id"),
    approvalId: text("approval_id"),
    proposedByRunId: text("proposed_by_run_id"),
    notes: text("notes"),
    ...timestamps,
  },
  (t) => [index("tracks_status").on(t.status)],
);
