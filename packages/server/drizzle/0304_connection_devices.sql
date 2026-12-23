DROP INDEX "oauth_refresh_tokens_workspace_idx";--> statement-breakpoint
ALTER TABLE "cli_logins" ADD COLUMN "device_id" uuid;--> statement-breakpoint
ALTER TABLE "oauth_grant_references" ADD COLUMN "device_id" uuid;--> statement-breakpoint
ALTER TABLE "oauth_grant_references" ADD COLUMN "device_name" text;--> statement-breakpoint
CREATE INDEX "oauth_refresh_tokens_grant_idx" ON "oauth_refresh_tokens" USING btree ("reference_id","user_id","client_id","created_at");