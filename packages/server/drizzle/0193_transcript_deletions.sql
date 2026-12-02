CREATE TABLE "transcript_deletions" (
	"attempt_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"recording_id" uuid NOT NULL,
	"provider_id" text NOT NULL,
	"final_after" timestamp with time zone NOT NULL,
	"due_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"tries" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "transcript_deletions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "transcript_deletions_due_idx" ON "transcript_deletions" USING btree ("due_at");