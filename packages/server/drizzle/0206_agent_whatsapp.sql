CREATE TABLE "agent_whatsapp_adapter_state" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_whatsapp_blocks" (
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	CONSTRAINT "agent_whatsapp_blocks_workspace_id_user_id_pk" PRIMARY KEY("workspace_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "agent_whatsapp_blocks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "agent_whatsapp_challenges" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"workspace_id" uuid NOT NULL,
	"phone" text NOT NULL,
	"session_digest" text NOT NULL,
	"code_digest" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_whatsapp_challenges" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "agent_whatsapp_inbox" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid,
	"link_id" uuid,
	"generation" integer,
	"session_id" uuid,
	"turn_id" uuid,
	"provider_message_id" text,
	"recipient" text,
	"body" text,
	"notice" text,
	"outcome" text,
	"state" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reply_started_at" timestamp with time zone,
	"announce_workspace" boolean DEFAULT false NOT NULL,
	"part" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "agent_whatsapp_inbox_state" CHECK ("agent_whatsapp_inbox"."state" in ('waiting', 'claimed', 'reply', 'sending', 'done'))
);
--> statement-breakpoint
ALTER TABLE "agent_whatsapp_inbox" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "agent_whatsapp_links" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"phone" text NOT NULL,
	"sender_id" text,
	"session_id" uuid,
	"generation" integer DEFAULT 1 NOT NULL,
	"activated_at" timestamp with time zone NOT NULL,
	"last_used_at" timestamp with time zone NOT NULL,
	"announce_workspace" boolean DEFAULT false NOT NULL,
	"phone_match" boolean DEFAULT true NOT NULL,
	"dispatch_hash" text,
	"dispatch_until" timestamp with time zone,
	CONSTRAINT "agent_whatsapp_links_phone_unique" UNIQUE("phone"),
	CONSTRAINT "agent_whatsapp_links_sender_id_unique" UNIQUE("sender_id"),
	CONSTRAINT "agent_whatsapp_links_user_uq" UNIQUE("user_id")
);
--> statement-breakpoint
ALTER TABLE "agent_whatsapp_links" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "agent_whatsapp_notices" (
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_whatsapp_notices_workspace_id_user_id_pk" PRIMARY KEY("workspace_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "agent_whatsapp_notices" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "agent_whatsapp_rates" (
	"key" text PRIMARY KEY NOT NULL,
	"count" integer NOT NULL,
	"resets_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_whatsapp_receipts" (
	"key" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_sessions" DROP CONSTRAINT "agent_sessions_client";--> statement-breakpoint
ALTER TABLE "agent_whatsapp_blocks" ADD CONSTRAINT "agent_whatsapp_blocks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_whatsapp_blocks" ADD CONSTRAINT "agent_whatsapp_blocks_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_whatsapp_challenges" ADD CONSTRAINT "agent_whatsapp_challenges_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_whatsapp_challenges" ADD CONSTRAINT "agent_whatsapp_challenges_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_whatsapp_inbox" ADD CONSTRAINT "agent_whatsapp_inbox_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_whatsapp_inbox" ADD CONSTRAINT "agent_whatsapp_inbox_link_id_agent_whatsapp_links_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."agent_whatsapp_links"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_whatsapp_inbox" ADD CONSTRAINT "agent_whatsapp_inbox_session_id_agent_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."agent_sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_whatsapp_inbox" ADD CONSTRAINT "agent_whatsapp_inbox_turn_id_agent_turns_id_fk" FOREIGN KEY ("turn_id") REFERENCES "public"."agent_turns"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_whatsapp_links" ADD CONSTRAINT "agent_whatsapp_links_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_whatsapp_links" ADD CONSTRAINT "agent_whatsapp_links_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_whatsapp_notices" ADD CONSTRAINT "agent_whatsapp_notices_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_whatsapp_notices" ADD CONSTRAINT "agent_whatsapp_notices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_whatsapp_blocks_user_idx" ON "agent_whatsapp_blocks" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "agent_whatsapp_challenges_workspace_idx" ON "agent_whatsapp_challenges" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "agent_whatsapp_inbox_link_idx" ON "agent_whatsapp_inbox" USING btree ("link_id","generation","created_at","id");--> statement-breakpoint
CREATE INDEX "agent_whatsapp_inbox_session_idx" ON "agent_whatsapp_inbox" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "agent_whatsapp_inbox_workspace_idx" ON "agent_whatsapp_inbox" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "agent_whatsapp_inbox_turn_idx" ON "agent_whatsapp_inbox" USING btree ("turn_id");--> statement-breakpoint
CREATE INDEX "agent_whatsapp_inbox_due_idx" ON "agent_whatsapp_inbox" USING btree ("state","next_attempt_at");--> statement-breakpoint
CREATE INDEX "agent_whatsapp_links_workspace_idx" ON "agent_whatsapp_links" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "agent_whatsapp_notices_user_idx" ON "agent_whatsapp_notices" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD CONSTRAINT "agent_sessions_client" CHECK (("agent_sessions"."client" is null or ("agent_sessions"."kind" = 'chat' and "agent_sessions"."client" in ('web', 'cli', 'whatsapp')) or ("agent_sessions"."kind" = 'task' and "agent_sessions"."client" = 'task')));--> statement-breakpoint
CREATE POLICY "agent_whatsapp_blocks_workspace" ON "agent_whatsapp_blocks" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("agent_whatsapp_blocks"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("agent_whatsapp_blocks"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "agent_whatsapp_challenges_workspace" ON "agent_whatsapp_challenges" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("agent_whatsapp_challenges"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("agent_whatsapp_challenges"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "agent_whatsapp_challenges_registry" ON "agent_whatsapp_challenges" AS PERMISSIVE FOR ALL TO "retainer_app" USING (current_setting('app.agent_whatsapp_registry', true) = 'on') WITH CHECK (current_setting('app.agent_whatsapp_registry', true) = 'on');--> statement-breakpoint
CREATE POLICY "agent_whatsapp_inbox_workspace" ON "agent_whatsapp_inbox" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("agent_whatsapp_inbox"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("agent_whatsapp_inbox"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "agent_whatsapp_inbox_registry" ON "agent_whatsapp_inbox" AS PERMISSIVE FOR ALL TO "retainer_app" USING (current_setting('app.agent_whatsapp_registry', true) = 'on') WITH CHECK (current_setting('app.agent_whatsapp_registry', true) = 'on');--> statement-breakpoint
CREATE POLICY "agent_whatsapp_links_workspace" ON "agent_whatsapp_links" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("agent_whatsapp_links"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("agent_whatsapp_links"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "agent_whatsapp_links_registry" ON "agent_whatsapp_links" AS PERMISSIVE FOR ALL TO "retainer_app" USING (current_setting('app.agent_whatsapp_registry', true) = 'on') WITH CHECK (current_setting('app.agent_whatsapp_registry', true) = 'on');--> statement-breakpoint
CREATE POLICY "agent_whatsapp_notices_workspace" ON "agent_whatsapp_notices" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("agent_whatsapp_notices"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("agent_whatsapp_notices"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);