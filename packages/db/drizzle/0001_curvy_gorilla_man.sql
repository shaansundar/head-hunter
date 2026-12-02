CREATE TABLE "conversation_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"conversation_id" text NOT NULL,
	"role" text NOT NULL,
	"kind" text DEFAULT 'text' NOT NULL,
	"content" jsonb NOT NULL,
	"run_id" text,
	"tool_use_id" text,
	"section" text,
	"answered" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "conversations" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"current_run_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "facts" (
	"id" text PRIMARY KEY NOT NULL,
	"ref" text NOT NULL,
	"kind" text NOT NULL,
	"subject" text NOT NULL,
	"body" jsonb NOT NULL,
	"source" text NOT NULL,
	"source_ref" text,
	"confidence" double precision DEFAULT 0.8 NOT NULL,
	"verified" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"supersedes_id" text,
	"provenance" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "facts_ref_unique" UNIQUE("ref")
);
--> statement-breakpoint
CREATE TABLE "profile_imports" (
	"id" text PRIMARY KEY NOT NULL,
	"source" text NOT NULL,
	"artifact_id" text,
	"filename" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"run_id" text,
	"extracted" jsonb,
	"rmd_draft" text,
	"fact_count" integer DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "question_bank" (
	"id" text PRIMARY KEY NOT NULL,
	"question_norm_hash" text NOT NULL,
	"question" text NOT NULL,
	"answer" jsonb NOT NULL,
	"answer_type" text DEFAULT 'text' NOT NULL,
	"scope" text DEFAULT 'global' NOT NULL,
	"scope_value" text,
	"source" text DEFAULT 'user' NOT NULL,
	"confidence" double precision DEFAULT 1 NOT NULL,
	"times_used" integer DEFAULT 0 NOT NULL,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "question_bank_question_norm_hash_unique" UNIQUE("question_norm_hash")
);
--> statement-breakpoint
CREATE INDEX "conv_msgs_conv" ON "conversation_messages" USING btree ("conversation_id","created_at");--> statement-breakpoint
CREATE INDEX "facts_kind_status" ON "facts" USING btree ("kind","status");