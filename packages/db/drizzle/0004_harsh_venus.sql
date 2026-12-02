CREATE TABLE "emails" (
	"id" text PRIMARY KEY NOT NULL,
	"gmail_id" text NOT NULL,
	"thread_id" text NOT NULL,
	"direction" text DEFAULT 'in' NOT NULL,
	"from" text DEFAULT '' NOT NULL,
	"to" text DEFAULT '' NOT NULL,
	"subject" text DEFAULT '' NOT NULL,
	"snippet" text DEFAULT '' NOT NULL,
	"body_text" text DEFAULT '' NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"labels" text[] DEFAULT '{}' NOT NULL,
	"classification" text,
	"confidence" double precision,
	"entity_ref" jsonb,
	"extracted" jsonb,
	"triage_run_id" text,
	"processed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "emails_gmail_id_unique" UNIQUE("gmail_id")
);
--> statement-breakpoint
CREATE INDEX "emails_thread" ON "emails" USING btree ("thread_id");--> statement-breakpoint
CREATE INDEX "emails_received" ON "emails" USING btree ("received_at");