CREATE TABLE "companies" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"name_norm" text NOT NULL,
	"domain" text,
	"aliases" text[] DEFAULT '{}' NOT NULL,
	"hq_region" text,
	"hq_country" text,
	"size" text,
	"stage" text,
	"ats_type" text,
	"ats_slug" text,
	"careers_url" text,
	"priority" integer DEFAULT 0 NOT NULL,
	"blocklisted" boolean DEFAULT false NOT NULL,
	"watch" boolean DEFAULT false NOT NULL,
	"track_ids" text[] DEFAULT '{}' NOT NULL,
	"last_swept_at" timestamp with time zone,
	"ats_resolved_at" timestamp with time zone,
	"notes" text,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "companies_domain_unique" UNIQUE("domain")
);
--> statement-breakpoint
CREATE TABLE "filter_results" (
	"id" text PRIMARY KEY NOT NULL,
	"posting_id" text NOT NULL,
	"track_id" text DEFAULT '' NOT NULL,
	"passed" boolean NOT NULL,
	"reasons" text[] DEFAULT '{}' NOT NULL,
	"eligibility" text DEFAULT 'unclear' NOT NULL,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job_postings" (
	"id" text PRIMARY KEY NOT NULL,
	"company_id" text,
	"company_name" text NOT NULL,
	"title" text NOT NULL,
	"title_norm" text NOT NULL,
	"locations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"workplace" text DEFAULT 'unknown' NOT NULL,
	"remote_scope" jsonb,
	"eligibility" text DEFAULT 'unclear' NOT NULL,
	"description_md" text DEFAULT '' NOT NULL,
	"salary" jsonb,
	"seniority" text,
	"employment_type" text,
	"posted_at" timestamp with time zone,
	"apply_url" text,
	"ats_type" text,
	"ats_job_id" text,
	"fingerprint" text NOT NULL,
	"status" text DEFAULT 'discovered' NOT NULL,
	"lead" boolean DEFAULT false NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_postings_fingerprint_unique" UNIQUE("fingerprint")
);
--> statement-breakpoint
CREATE TABLE "job_sightings" (
	"id" text PRIMARY KEY NOT NULL,
	"posting_id" text NOT NULL,
	"source_id" text NOT NULL,
	"source_type" text NOT NULL,
	"external_id" text NOT NULL,
	"url" text,
	"raw" jsonb NOT NULL,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "matches" (
	"id" text PRIMARY KEY NOT NULL,
	"posting_id" text NOT NULL,
	"track_id" text NOT NULL,
	"score" double precision,
	"subscores" jsonb,
	"tier" text,
	"eligibility" text DEFAULT 'unclear' NOT NULL,
	"rationale" jsonb,
	"scorer_run_id" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"user_verdict" text,
	"verdict_reason" text,
	"verdict_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sources" (
	"id" text PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"key" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"cadence_minutes" integer DEFAULT 360 NOT NULL,
	"health" jsonb DEFAULT '{"status":"unknown","consecutiveFailures":0,"lastError":null,"lastSuccessAt":null,"lastCount":0}'::jsonb NOT NULL,
	"last_run_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tracks" (
	"id" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"family" text NOT NULL,
	"seniority" text NOT NULL,
	"status" text DEFAULT 'proposed' NOT NULL,
	"hypothesis" jsonb NOT NULL,
	"search" jsonb NOT NULL,
	"resume_document_id" text,
	"approval_id" text,
	"proposed_by_run_id" text,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "companies_name_norm" ON "companies" USING btree ("name_norm");--> statement-breakpoint
CREATE INDEX "companies_watch" ON "companies" USING btree ("watch");--> statement-breakpoint
CREATE UNIQUE INDEX "filter_results_posting_track" ON "filter_results" USING btree ("posting_id","track_id");--> statement-breakpoint
CREATE INDEX "postings_status" ON "job_postings" USING btree ("status");--> statement-breakpoint
CREATE INDEX "postings_company" ON "job_postings" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "postings_seen" ON "job_postings" USING btree ("last_seen_at");--> statement-breakpoint
CREATE UNIQUE INDEX "sightings_source_ext" ON "job_sightings" USING btree ("source_id","external_id");--> statement-breakpoint
CREATE INDEX "sightings_posting" ON "job_sightings" USING btree ("posting_id");--> statement-breakpoint
CREATE UNIQUE INDEX "matches_posting_track" ON "matches" USING btree ("posting_id","track_id");--> statement-breakpoint
CREATE INDEX "matches_tier" ON "matches" USING btree ("tier");--> statement-breakpoint
CREATE UNIQUE INDEX "sources_type_key" ON "sources" USING btree ("type","key");--> statement-breakpoint
CREATE INDEX "tracks_status" ON "tracks" USING btree ("status");