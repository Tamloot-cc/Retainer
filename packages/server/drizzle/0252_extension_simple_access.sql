DROP POLICY "extension_access_approvals_workspace" ON "extension_access_approvals" CASCADE;--> statement-breakpoint
DROP TABLE "extension_access_approvals" CASCADE;--> statement-breakpoint
ALTER TABLE "extension_installations" DROP CONSTRAINT "extension_installations_state";--> statement-breakpoint
ALTER TABLE "extension_installations" ADD COLUMN "upgrade_input_keys" text[];--> statement-breakpoint
ALTER TABLE "extension_installations" ADD COLUMN "upgrade_setup_failed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "extension_installations" ADD COLUMN "version_changed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "extension_pending_secrets" ADD COLUMN "release_digest" text;--> statement-breakpoint
ALTER TABLE "extension_installations" ADD CONSTRAINT "extension_installations_state" CHECK ("extension_installations"."state" in ('installing', 'active', 'setup_failed', 'disabled', 'upgrading', 'uninstalling', 'uninstalled'));