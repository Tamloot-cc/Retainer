CREATE TABLE "platform_admin_audit" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"action" text NOT NULL,
	"user_id" uuid NOT NULL,
	"grant_id" uuid NOT NULL,
	"workspace_id" uuid,
	"session_id" uuid,
	"operator" text,
	"at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "platform_admin_audit_action" CHECK (("platform_admin_audit"."action" in ('grant', 'revoke') and "platform_admin_audit"."operator" is not null and "platform_admin_audit"."workspace_id" is null and "platform_admin_audit"."session_id" is null) or ("platform_admin_audit"."action" = 'enter' and "platform_admin_audit"."operator" is null and "platform_admin_audit"."workspace_id" is not null and "platform_admin_audit"."session_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "platform_admin_audit" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "platform_admin_grants" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "platform_admin_grants" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD COLUMN "access_kind" text DEFAULT 'ordinary' NOT NULL;--> statement-breakpoint
ALTER TABLE "customer_agent_proposals" ADD COLUMN "proposed_by_staff" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD COLUMN "tester_staff" jsonb;--> statement-breakpoint
ALTER TABLE "routine_sources" ADD COLUMN "authoring_scope" text;--> statement-breakpoint
ALTER TABLE "platform_admin_grants" ADD CONSTRAINT "platform_admin_grants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "platform_admin_audit_grant_idx" ON "platform_admin_audit" USING btree ("grant_id","at");--> statement-breakpoint
CREATE INDEX "platform_admin_audit_entry_idx" ON "platform_admin_audit" USING btree ("grant_id","session_id","workspace_id") WHERE "platform_admin_audit"."action" = 'enter';--> statement-breakpoint
CREATE UNIQUE INDEX "platform_admin_active_grant" ON "platform_admin_grants" USING btree ("user_id") WHERE "platform_admin_grants"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX "platform_admin_grants_user_idx" ON "platform_admin_grants" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD CONSTRAINT "agent_sessions_access_kind" CHECK ("agent_sessions"."access_kind" = 'ordinary' or ("agent_sessions"."access_kind" = 'staff' and "agent_sessions"."kind" = 'chat' and "agent_sessions"."client" is not distinct from 'web' and "agent_sessions"."person_id" is null));