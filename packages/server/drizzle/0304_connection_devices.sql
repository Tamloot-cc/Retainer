ALTER TABLE "cli_logins" ADD COLUMN "device_id" uuid;--> statement-breakpoint
ALTER TABLE "oauth_grant_references" ADD COLUMN "device_id" uuid;--> statement-breakpoint
ALTER TABLE "oauth_grant_references" ADD COLUMN "device_name" text;