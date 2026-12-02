import { boolean, doublePrecision, index, integer, jsonb, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { id, timestamps, ts } from "./common";

export type EntityRefJson = { kind: string; id: string };

export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  createdAt: timestamps.createdAt,
  updatedAt: timestamps.updatedAt,
});

export const actionLog = pgTable(
  "action_log",
  {
    id: id(),
    actionType: text("action_type").notNull(),
    channel: text("channel").notNull(),
    targetRef: jsonb("target_ref").$type<EntityRefJson>().notNull(),
    idempotencyKey: text("idempotency_key").unique(),
    requestedKey: text("requested_key").notNull(),
    status: text("status").notNull(),
    blockedReason: text("blocked_reason"),
    dryRun: boolean("dry_run").notNull().default(true),
    costUsd: doublePrecision("cost_usd").notNull().default(0),
    approvalId: text("approval_id"),
    meta: jsonb("meta").$type<Record<string, unknown>>().notNull().default({}),
    evidenceArtifactIds: text("evidence_artifact_ids").array().notNull().default([]),
    externalId: text("external_id"),
    error: text("error"),
    at: ts("at").notNull().defaultNow(),
    ...timestamps,
  },
  (t) => [index("action_log_type_at").on(t.actionType, t.at), index("action_log_status").on(t.status)],
);

export const agentRuns = pgTable(
  "agent_runs",
  {
    id: id(),
    agent: text("agent").notNull(),
    promptVersion: text("prompt_version"),
    parentRunId: text("parent_run_id"),
    entityRef: jsonb("entity_ref").$type<EntityRefJson | null>(),
    status: text("status").notNull(),
    model: text("model").notNull(),
    effort: text("effort").notNull(),
    input: jsonb("input"),
    output: jsonb("output"),
    error: text("error"),
    tokensIn: integer("tokens_in").notNull().default(0),
    tokensOut: integer("tokens_out").notNull().default(0),
    cacheRead: integer("cache_read").notNull().default(0),
    cacheWrite: integer("cache_write").notNull().default(0),
    costUsd: doublePrecision("cost_usd").notNull().default(0),
    dryRun: boolean("dry_run").notNull().default(false),
    /** Persisted conversation for suspendable runs (append-only raw content blocks). */
    state: jsonb("state"),
    startedAt: ts("started_at").notNull().defaultNow(),
    endedAt: ts("ended_at"),
    ...timestamps,
  },
  (t) => [index("agent_runs_agent_started").on(t.agent, t.startedAt), index("agent_runs_status").on(t.status)],
);

export const agentSteps = pgTable(
  "agent_steps",
  {
    id: id(),
    runId: text("run_id").notNull(),
    seq: integer("seq").notNull(),
    type: text("type").notNull(),
    name: text("name"),
    data: jsonb("data"),
    tokens: integer("tokens").notNull().default(0),
    costUsd: doublePrecision("cost_usd").notNull().default(0),
    ms: integer("ms").notNull().default(0),
    ...timestamps,
  },
  (t) => [uniqueIndex("agent_steps_run_seq").on(t.runId, t.seq)],
);

export const artifacts = pgTable("artifacts", {
  id: id(),
  sha256: text("sha256").notNull().unique(),
  kind: text("kind").notNull(),
  path: text("path").notNull(),
  bytes: integer("bytes").notNull(),
  mime: text("mime").notNull(),
  meta: jsonb("meta").$type<Record<string, unknown>>().notNull().default({}),
  ...timestamps,
});

export const notifications = pgTable(
  "notifications",
  {
    id: id(),
    channel: text("channel").notNull(),
    kind: text("kind").notNull(),
    title: text("title").notNull().default(""),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    priority: text("priority").notNull().default("normal"),
    status: text("status").notNull().default("pending"),
    externalId: text("external_id"),
    sentAt: ts("sent_at"),
    readAt: ts("read_at"),
    ...timestamps,
  },
  (t) => [index("notifications_status").on(t.status, t.createdAt)],
);

export const humanTasks = pgTable(
  "human_tasks",
  {
    id: id(),
    kind: text("kind").notNull(),
    prompt: text("prompt").notNull(),
    widget: jsonb("widget"),
    context: jsonb("context").$type<Record<string, unknown>>().notNull().default({}),
    status: text("status").notNull().default("open"),
    /** What to resume when resolved: { queue, data } or { runId }. */
    blockingJob: jsonb("blocking_job").$type<Record<string, unknown> | null>(),
    entityRef: jsonb("entity_ref").$type<EntityRefJson | null>(),
    answer: jsonb("answer"),
    expiresAt: ts("expires_at"),
    notifiedAt: ts("notified_at"),
    resolvedAt: ts("resolved_at"),
    ...timestamps,
  },
  (t) => [index("human_tasks_status").on(t.status)],
);

export const approvals = pgTable(
  "approvals",
  {
    id: id(),
    kind: text("kind").notNull(),
    title: text("title").notNull().default(""),
    entityRef: jsonb("entity_ref").$type<EntityRefJson | null>(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: text("status").notNull().default("pending"),
    tier: text("tier"),
    decidedVia: text("decided_via"),
    decidedAt: ts("decided_at"),
    reason: text("reason"),
    reasonChip: text("reason_chip"),
    edits: jsonb("edits"),
    expiresAt: ts("expires_at"),
    ...timestamps,
  },
  (t) => [index("approvals_status").on(t.status, t.kind)],
);

export const timelineEvents = pgTable(
  "timeline_events",
  {
    id: id(),
    entityRef: jsonb("entity_ref").$type<EntityRefJson>().notNull(),
    entityKind: text("entity_kind").notNull(),
    entityId: text("entity_id").notNull(),
    type: text("type").notNull(),
    fromState: text("from_state"),
    toState: text("to_state"),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    at: ts("at").notNull().defaultNow(),
    ...timestamps,
  },
  (t) => [index("timeline_entity").on(t.entityKind, t.entityId, t.at)],
);

export const credentialsIndex = pgTable("credentials_index", {
  id: id(),
  name: text("name").notNull().unique(),
  keychainService: text("keychain_service").notNull(),
  keychainAccount: text("keychain_account").notNull(),
  kind: text("kind").notNull(),
  status: text("status").notNull().default("unknown"),
  lastVerifiedAt: ts("last_verified_at"),
  ...timestamps,
});

export const llmBatches = pgTable("llm_batches", {
  id: id(),
  anthropicBatchId: text("anthropic_batch_id").notNull().unique(),
  purpose: text("purpose").notNull(),
  status: text("status").notNull(),
  requestCount: integer("request_count").notNull(),
  meta: jsonb("meta").$type<Record<string, unknown>>().notNull().default({}),
  submittedAt: ts("submitted_at").notNull().defaultNow(),
  endedAt: ts("ended_at"),
  ...timestamps,
});
