import { doublePrecision, index, jsonb, pgTable, text } from "drizzle-orm/pg-core";
import { id, timestamps, ts } from "./common";

export const emails = pgTable(
  "emails",
  {
    id: id(),
    gmailId: text("gmail_id").notNull().unique(),
    threadId: text("thread_id").notNull(),
    /** in | out */
    direction: text("direction").notNull().default("in"),
    from: text("from").notNull().default(""),
    to: text("to").notNull().default(""),
    subject: text("subject").notNull().default(""),
    snippet: text("snippet").notNull().default(""),
    bodyText: text("body_text").notNull().default(""),
    receivedAt: ts("received_at").notNull(),
    labels: text("labels").array().notNull().default([]),
    classification: text("classification"),
    confidence: doublePrecision("confidence"),
    entityRef: jsonb("entity_ref").$type<{ kind: string; id: string } | null>(),
    extracted: jsonb("extracted").$type<Record<string, unknown>>(),
    triageRunId: text("triage_run_id"),
    processedAt: ts("processed_at"),
    ...timestamps,
  },
  (t) => [index("emails_thread").on(t.threadId), index("emails_received").on(t.receivedAt)],
);
