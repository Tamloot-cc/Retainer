CREATE TABLE "agent_trust" (
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"client_id" text NOT NULL,
	"trusted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_trust_workspace_id_user_id_client_id_pk" PRIMARY KEY("workspace_id","user_id","client_id")
);
--> statement-breakpoint
ALTER TABLE "agent_trust" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP POLICY "automation_client_approvals_read" ON "automation_client_approvals" CASCADE;--> statement-breakpoint
DROP POLICY "automation_client_approvals_lock" ON "automation_client_approvals" CASCADE;--> statement-breakpoint
DROP POLICY "automation_client_approvals_control" ON "automation_client_approvals" CASCADE;--> statement-breakpoint
DROP TABLE "automation_client_approvals" CASCADE;--> statement-breakpoint
ALTER TABLE "agent_whatsapp_links" ADD COLUMN "trusted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "automation_requests" ADD COLUMN "connection" jsonb;--> statement-breakpoint
ALTER TABLE "automation_requests" ADD COLUMN "parts" jsonb;--> statement-breakpoint
ALTER TABLE "automation_requests" ADD COLUMN "decision" jsonb;--> statement-breakpoint
ALTER TABLE "automation_requests" ADD COLUMN "progress" jsonb;--> statement-breakpoint
ALTER TABLE "automation_requests" ADD COLUMN "advance_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "automation_requests" ADD COLUMN "advance_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "automation_requests" ADD COLUMN "live_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "automation_requests" ADD COLUMN "notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "cli_logins" ADD COLUMN "trusted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_trust" ADD CONSTRAINT "agent_trust_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_trust" ADD CONSTRAINT "agent_trust_consent_fk" FOREIGN KEY ("client_id","user_id","workspace_id") REFERENCES "public"."oauth_consents"("client_id","user_id","reference_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "automation_requests_advance_idx" ON "automation_requests" USING btree ("advance_at") WHERE "automation_requests"."advance_at" is not null and "automation_requests"."cancelled_at" is null;--> statement-breakpoint
CREATE INDEX "automation_requests_notify_idx" ON "automation_requests" USING btree ("live_at") WHERE "automation_requests"."live_at" is not null and "automation_requests"."notified_at" is null;--> statement-breakpoint
CREATE POLICY "agent_whatsapp_links_control" ON "agent_whatsapp_links" AS PERMISSIVE FOR ALL TO "retainer_control" USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "automation_requests_control" ON "automation_requests" AS PERMISSIVE FOR SELECT TO "retainer_control" USING ("automation_requests"."live_at" is not null);--> statement-breakpoint
CREATE POLICY "agent_trust_control" ON "agent_trust" AS PERMISSIVE FOR ALL TO "retainer_control" USING (true) WITH CHECK (true);