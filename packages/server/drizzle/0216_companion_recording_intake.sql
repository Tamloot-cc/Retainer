CREATE TABLE "recall_deletions" (
	"upload_id" uuid PRIMARY KEY NOT NULL,
	"region" text NOT NULL,
	"due_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "recall_deletions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "oauth_grant_references" DROP CONSTRAINT "oauth_grant_references_kind";--> statement-breakpoint
ALTER TABLE "recordings" ADD COLUMN "recall_wake" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "recordings" ADD COLUMN "app_version" text;--> statement-breakpoint
ALTER TABLE "recordings" ADD COLUMN "app_platform" text;--> statement-breakpoint
ALTER TABLE "recordings" ADD COLUMN "notes" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "recordings" ADD COLUMN "provider_speaker_timeline" jsonb;--> statement-breakpoint
CREATE INDEX "recall_deletions_due_idx" ON "recall_deletions" USING btree ("region","due_at");--> statement-breakpoint
CREATE UNIQUE INDEX "recordings_recall_upload_idx" ON "recordings" USING btree (("provider_ref"->>'uploadId')) WHERE "recordings"."intake"='recall';--> statement-breakpoint
ALTER TABLE "oauth_grant_references" ADD CONSTRAINT "oauth_grant_references_kind" CHECK (("oauth_grant_references"."kind"='person' and "oauth_grant_references"."workspace_id" is not null and "oauth_grant_references"."id"="oauth_grant_references"."workspace_id" and "oauth_grant_references"."credential_id" is null and "oauth_grant_references"."cli_login_id" is null)
      or ("oauth_grant_references"."kind"='installation' and "oauth_grant_references"."workspace_id" is not null and "oauth_grant_references"."credential_id" is not null and "oauth_grant_references"."id"="oauth_grant_references"."credential_id" and "oauth_grant_references"."cli_login_id" is null)
      or ("oauth_grant_references"."kind"='cli' and "oauth_grant_references"."workspace_id" is null and "oauth_grant_references"."credential_id" is null and "oauth_grant_references"."cli_login_id" is not null and "oauth_grant_references"."id"="oauth_grant_references"."cli_login_id")
      or ("oauth_grant_references"."kind"='recorder' and "oauth_grant_references"."workspace_id" is not null and "oauth_grant_references"."credential_id" is null and "oauth_grant_references"."cli_login_id" is null));