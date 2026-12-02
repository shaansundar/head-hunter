CREATE TABLE "compilations" (
	"id" text PRIMARY KEY NOT NULL,
	"revision_id" text NOT NULL,
	"template_name" text NOT NULL,
	"params" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"params_hash" text NOT NULL,
	"status" text NOT NULL,
	"pages" integer,
	"fit_report" jsonb,
	"lint_report" jsonb,
	"pdf_artifact_id" text,
	"png_artifact_ids" text[] DEFAULT '{}' NOT NULL,
	"fitted_ast" jsonb,
	"error" text,
	"ms" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "resume_documents" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"parent_id" text,
	"track_id" text,
	"posting_id" text,
	"template_name" text DEFAULT 'ats-plain' NOT NULL,
	"head_revision_id" text,
	"base_parent_revision_id" text,
	"page_budget" integer DEFAULT 1 NOT NULL,
	"locked" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "resume_revisions" (
	"id" text PRIMARY KEY NOT NULL,
	"document_id" text NOT NULL,
	"parent_revision_id" text,
	"content_md" text NOT NULL,
	"ast" jsonb NOT NULL,
	"author" text NOT NULL,
	"message" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "resume_templates" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"path" text NOT NULL,
	"ats_safe" boolean DEFAULT false NOT NULL,
	"preview_artifact_id" text,
	"status" text DEFAULT 'active' NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "resume_templates_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "compilations_key" ON "compilations" USING btree ("revision_id","template_name","params_hash");--> statement-breakpoint
CREATE INDEX "resume_docs_kind" ON "resume_documents" USING btree ("kind");--> statement-breakpoint
CREATE INDEX "resume_docs_parent" ON "resume_documents" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX "resume_revs_doc" ON "resume_revisions" USING btree ("document_id","created_at");