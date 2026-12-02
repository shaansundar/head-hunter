CREATE TABLE "contact_links" (
	"id" text PRIMARY KEY NOT NULL,
	"contact_id" text NOT NULL,
	"application_id" text NOT NULL,
	"relevance" double precision DEFAULT 0.5 NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "contacts" (
	"id" text PRIMARY KEY NOT NULL,
	"company_id" text,
	"company_name" text NOT NULL,
	"full_name" text NOT NULL,
	"title" text,
	"role_type" text DEFAULT 'other' NOT NULL,
	"linkedin_url" text,
	"email" text,
	"email_status" text,
	"email_source" text,
	"location" text,
	"source" text DEFAULT 'manual' NOT NULL,
	"confidence" double precision DEFAULT 0.5 NOT NULL,
	"do_not_contact" boolean DEFAULT false NOT NULL,
	"last_contacted_at" timestamp with time zone,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contacts_linkedin_url_unique" UNIQUE("linkedin_url")
);
--> statement-breakpoint
CREATE TABLE "outreach_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"thread_id" text NOT NULL,
	"step" integer NOT NULL,
	"kind" text NOT NULL,
	"subject" text,
	"body" text NOT NULL,
	"variant" text,
	"fact_refs" text[] DEFAULT '{}' NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"scheduled_for" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"approval_id" text,
	"external_id" text,
	"idempotency_key" text NOT NULL,
	"audit" jsonb,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outreach_threads" (
	"id" text PRIMARY KEY NOT NULL,
	"contact_id" text NOT NULL,
	"application_id" text,
	"channel" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"gmail_thread_id" text,
	"linkedin_thread_url" text,
	"invite_status" text DEFAULT 'none' NOT NULL,
	"invite_sent_at" timestamp with time zone,
	"variant" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "contact_links_pair" ON "contact_links" USING btree ("contact_id","application_id");--> statement-breakpoint
CREATE INDEX "contacts_company" ON "contacts" USING btree ("company_id");--> statement-breakpoint
CREATE INDEX "contacts_email" ON "contacts" USING btree ("email");--> statement-breakpoint
CREATE UNIQUE INDEX "outreach_idem" ON "outreach_messages" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "outreach_status" ON "outreach_messages" USING btree ("status","scheduled_for");--> statement-breakpoint
CREATE INDEX "threads_contact" ON "outreach_threads" USING btree ("contact_id");--> statement-breakpoint
CREATE INDEX "threads_gmail" ON "outreach_threads" USING btree ("gmail_thread_id");--> statement-breakpoint
CREATE INDEX "threads_app" ON "outreach_threads" USING btree ("application_id");