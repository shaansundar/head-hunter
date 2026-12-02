CREATE TABLE "application_events" (
	"id" text PRIMARY KEY NOT NULL,
	"application_id" text NOT NULL,
	"type" text NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"artifact_ids" text[] DEFAULT '{}' NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "applications" (
	"id" text PRIMARY KEY NOT NULL,
	"posting_id" text NOT NULL,
	"match_id" text,
	"track_id" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"method" text,
	"resume_document_id" text,
	"resume_revision_id" text,
	"resume_compilation_id" text,
	"letter_document_id" text,
	"letter_compilation_id" text,
	"research_brief_id" text,
	"answers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"audit" jsonb,
	"package_meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"approval_id" text,
	"account_ref" text,
	"submitted_at" timestamp with time zone,
	"confirmed_at" timestamp with time zone,
	"confirmation" jsonb,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"idempotency_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "research_briefs" (
	"id" text PRIMARY KEY NOT NULL,
	"company_id" text,
	"company_name" text NOT NULL,
	"posting_id" text,
	"brief" jsonb NOT NULL,
	"sources" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"run_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "application_events_app" ON "application_events" USING btree ("application_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "applications_idem" ON "applications" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "applications_status" ON "applications" USING btree ("status");--> statement-breakpoint
CREATE INDEX "research_company" ON "research_briefs" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "research_company_name" ON "research_briefs" USING btree ("company_name");