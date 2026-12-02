import { boolean, doublePrecision, index, integer, jsonb, pgTable, text } from "drizzle-orm/pg-core";
import { id, timestamps, ts } from "./common";

export const facts = pgTable(
  "facts",
  {
    id: id(),
    /** Short public reference used in RMD `fact=` attributes. */
    ref: text("ref").notNull().unique(),
    kind: text("kind").notNull(),
    subject: text("subject").notNull(),
    body: jsonb("body").$type<Record<string, unknown>>().notNull(),
    source: text("source").notNull(),
    sourceRef: text("source_ref"),
    confidence: doublePrecision("confidence").notNull().default(0.8),
    verified: boolean("verified").notNull().default(false),
    /** active | rejected | superseded */
    status: text("status").notNull().default("active"),
    supersedesId: text("supersedes_id"),
    /** Where it came from: { quote, page, runId, question }. */
    provenance: jsonb("provenance").$type<Record<string, unknown>>().notNull().default({}),
    ...timestamps,
  },
  (t) => [index("facts_kind_status").on(t.kind, t.status)],
);

export const questionBank = pgTable("question_bank", {
  id: id(),
  questionNormHash: text("question_norm_hash").notNull().unique(),
  question: text("question").notNull(),
  answer: jsonb("answer").notNull(),
  answerType: text("answer_type").notNull().default("text"),
  /** global | company | ats */
  scope: text("scope").notNull().default("global"),
  scopeValue: text("scope_value"),
  source: text("source").notNull().default("user"),
  confidence: doublePrecision("confidence").notNull().default(1),
  timesUsed: integer("times_used").notNull().default(0),
  lastUsedAt: ts("last_used_at"),
  ...timestamps,
});

export const conversations = pgTable("conversations", {
  id: id(),
  kind: text("kind").notNull(),
  title: text("title").notNull().default(""),
  status: text("status").notNull().default("active"),
  /** e.g. interview section progress { sections: { roles: "done" }, current: "roles" } */
  state: jsonb("state").$type<Record<string, unknown>>().notNull().default({}),
  currentRunId: text("current_run_id"),
  ...timestamps,
});

/** UI transcript of a conversation (append-only). The raw LLM history lives in agent_runs.state. */
export const conversationMessages = pgTable(
  "conversation_messages",
  {
    id: id(),
    conversationId: text("conversation_id").notNull(),
    role: text("role").notNull(),
    kind: text("kind").notNull().default("text"),
    content: jsonb("content").$type<Record<string, unknown>>().notNull(),
    runId: text("run_id"),
    toolUseId: text("tool_use_id"),
    section: text("section"),
    answered: boolean("answered").notNull().default(false),
    ...timestamps,
  },
  (t) => [index("conv_msgs_conv").on(t.conversationId, t.createdAt)],
);

export const profileImports = pgTable("profile_imports", {
  id: id(),
  source: text("source").notNull(),
  artifactId: text("artifact_id"),
  filename: text("filename"),
  status: text("status").notNull().default("pending"),
  runId: text("run_id"),
  extracted: jsonb("extracted"),
  rmdDraft: text("rmd_draft"),
  factCount: integer("fact_count").notNull().default(0),
  error: text("error"),
  ...timestamps,
});
