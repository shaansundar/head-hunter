import { boolean, doublePrecision, index, integer, jsonb, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { id, timestamps, ts } from "./common";

export const companies = pgTable(
  "companies",
  {
    id: id(),
    name: text("name").notNull(),
    nameNorm: text("name_norm").notNull(),
    domain: text("domain").unique(),
    aliases: text("aliases").array().notNull().default([]),
    hqRegion: text("hq_region"),
    hqCountry: text("hq_country"),
    size: text("size"),
    stage: text("stage"),
    atsType: text("ats_type"),
    atsSlug: text("ats_slug"),
    careersUrl: text("careers_url"),
    priority: integer("priority").notNull().default(0),
    blocklisted: boolean("blocklisted").notNull().default(false),
    watch: boolean("watch").notNull().default(false),
    trackIds: text("track_ids").array().notNull().default([]),
    lastSweptAt: ts("last_swept_at"),
    atsResolvedAt: ts("ats_resolved_at"),
    notes: text("notes"),
    meta: jsonb("meta").$type<Record<string, unknown>>().notNull().default({}),
    ...timestamps,
  },
  (t) => [uniqueIndex("companies_name_norm").on(t.nameNorm), index("companies_watch").on(t.watch)],
);

export const sources = pgTable(
  "sources",
  {
    id: id(),
    /** connector type, e.g. greenhouse, remoteok, linkedin_guest */
    type: text("type").notNull(),
    /** instance key: company slug for ATS sources, a query for search sources, "default" for boards */
    key: text("key").notNull(),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    enabled: boolean("enabled").notNull().default(true),
    cadenceMinutes: integer("cadence_minutes").notNull().default(360),
    health: jsonb("health")
      .$type<{
        status: string;
        consecutiveFailures: number;
        lastError: string | null;
        lastSuccessAt: string | null;
        lastCount: number;
      }>()
      .notNull()
      .default({ status: "unknown", consecutiveFailures: 0, lastError: null, lastSuccessAt: null, lastCount: 0 }),
    lastRunAt: ts("last_run_at"),
    ...timestamps,
  },
  (t) => [uniqueIndex("sources_type_key").on(t.type, t.key)],
);

export const jobPostings = pgTable(
  "job_postings",
  {
    id: id(),
    companyId: text("company_id"),
    companyName: text("company_name").notNull(),
    title: text("title").notNull(),
    titleNorm: text("title_norm").notNull(),
    locations: jsonb("locations")
      .$type<{ raw: string; city: string | null; country: string | null; region: string | null }[]>()
      .notNull()
      .default([]),
    /** onsite | hybrid | remote | unknown */
    workplace: text("workplace").notNull().default("unknown"),
    remoteScope: jsonb("remote_scope").$type<Record<string, unknown> | null>(),
    /** eligible | ineligible | unclear (deterministic pre-check; the scorer refines it per track) */
    eligibility: text("eligibility").notNull().default("unclear"),
    descriptionMd: text("description_md").notNull().default(""),
    salary: jsonb("salary").$type<{
      min: number | null;
      max: number | null;
      currency: string | null;
      period: string | null;
    } | null>(),
    seniority: text("seniority"),
    employmentType: text("employment_type"),
    postedAt: ts("posted_at"),
    applyUrl: text("apply_url"),
    atsType: text("ats_type"),
    atsJobId: text("ats_job_id"),
    fingerprint: text("fingerprint").notNull().unique(),
    status: text("status").notNull().default("discovered"),
    lead: boolean("lead").notNull().default(false),
    firstSeenAt: ts("first_seen_at").notNull().defaultNow(),
    lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
    closedAt: ts("closed_at"),
    ...timestamps,
  },
  (t) => [
    index("postings_status").on(t.status),
    index("postings_company").on(t.companyId),
    index("postings_seen").on(t.lastSeenAt),
  ],
);

export const jobSightings = pgTable(
  "job_sightings",
  {
    id: id(),
    postingId: text("posting_id").notNull(),
    sourceId: text("source_id").notNull(),
    sourceType: text("source_type").notNull(),
    externalId: text("external_id").notNull(),
    url: text("url"),
    raw: jsonb("raw").notNull(),
    seenAt: ts("seen_at").notNull().defaultNow(),
    ...timestamps,
  },
  (t) => [uniqueIndex("sightings_source_ext").on(t.sourceId, t.externalId), index("sightings_posting").on(t.postingId)],
);

export const filterResults = pgTable(
  "filter_results",
  {
    id: id(),
    postingId: text("posting_id").notNull(),
    /** null = global filters (location, age, blocklist); otherwise per-track filters */
    trackId: text("track_id").notNull().default(""),
    passed: boolean("passed").notNull(),
    reasons: text("reasons").array().notNull().default([]),
    eligibility: text("eligibility").notNull().default("unclear"),
    details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
    ...timestamps,
  },
  (t) => [uniqueIndex("filter_results_posting_track").on(t.postingId, t.trackId)],
);

export const matches = pgTable(
  "matches",
  {
    id: id(),
    postingId: text("posting_id").notNull(),
    trackId: text("track_id").notNull(),
    score: doublePrecision("score"),
    subscores: jsonb("subscores").$type<Record<string, number>>(),
    /** A | B | C */
    tier: text("tier"),
    eligibility: text("eligibility").notNull().default("unclear"),
    rationale: jsonb("rationale").$type<Record<string, unknown>>(),
    scorerRunId: text("scorer_run_id"),
    /** pending | queued | scored | failed */
    status: text("status").notNull().default("pending"),
    userVerdict: text("user_verdict"),
    verdictReason: text("verdict_reason"),
    verdictAt: ts("verdict_at"),
    ...timestamps,
  },
  (t) => [uniqueIndex("matches_posting_track").on(t.postingId, t.trackId), index("matches_tier").on(t.tier)],
);
