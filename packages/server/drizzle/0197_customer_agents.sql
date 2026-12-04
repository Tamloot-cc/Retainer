CREATE TABLE "customer_action_calls" (
	"workspace_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"input" jsonb NOT NULL,
	"effect" text NOT NULL,
	"result" jsonb,
	"touched_records" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_action_calls_workspace_id_conversation_id_key_pk" PRIMARY KEY("workspace_id","conversation_id","key")
);
--> statement-breakpoint
ALTER TABLE "customer_action_calls" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "customer_agent_proposals" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"base_version_id" uuid,
	"definition" jsonb NOT NULL,
	"proposed_by" jsonb NOT NULL,
	"published_version_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "customer_agent_proposals" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "customer_agent_versions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"definition" jsonb NOT NULL,
	"contracts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"published_by" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_agent_versions_ws_agent_id_uq" UNIQUE("workspace_id","agent_id","id")
);
--> statement-breakpoint
ALTER TABLE "customer_agent_versions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "customer_agents" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"active_version_id" uuid,
	"pause_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_agents_ws_id_uq" UNIQUE("workspace_id","id")
);
--> statement-breakpoint
ALTER TABLE "customer_agents" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "customer_conversations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"agent_id" uuid,
	"version_id" uuid,
	"preview_by" jsonb,
	"preview_definition" jsonb,
	"tester_person_id" text,
	"channel" text NOT NULL,
	"direction" text DEFAULT 'inbound' NOT NULL,
	"caller_number" text,
	"status" text NOT NULL,
	"admission_expires_at" timestamp with time zone NOT NULL,
	"deadline" timestamp with time zone NOT NULL,
	"model" jsonb NOT NULL,
	"scope" jsonb,
	"slots" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"finish" jsonb,
	"outcome" text,
	"event_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_conversations_ws_id_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "customer_conversations_status" CHECK ("customer_conversations"."status" in ('ringing','open','ended','logged','missed')),
	CONSTRAINT "customer_conversations_channel" CHECK ("customer_conversations"."channel" in ('voice','text')),
	CONSTRAINT "customer_conversations_version" CHECK (("customer_conversations"."preview_by" is null and "customer_conversations"."agent_id" is not null and "customer_conversations"."version_id" is not null and "customer_conversations"."preview_definition" is null) or ("customer_conversations"."preview_by" is not null and "customer_conversations"."version_id" is null and "customer_conversations"."preview_definition" is not null))
);
--> statement-breakpoint
ALTER TABLE "customer_conversations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "customer_action_calls" ADD CONSTRAINT "customer_action_calls_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_action_calls" ADD CONSTRAINT "customer_action_calls_conversation_fk" FOREIGN KEY ("workspace_id","conversation_id") REFERENCES "public"."customer_conversations"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_agent_proposals" ADD CONSTRAINT "customer_agent_proposals_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_agent_proposals" ADD CONSTRAINT "customer_agent_proposals_agent_fk" FOREIGN KEY ("workspace_id","agent_id") REFERENCES "public"."customer_agents"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_agent_versions" ADD CONSTRAINT "customer_agent_versions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_agent_versions" ADD CONSTRAINT "customer_agent_versions_agent_fk" FOREIGN KEY ("workspace_id","agent_id") REFERENCES "public"."customer_agents"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_agents" ADD CONSTRAINT "customer_agents_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_agents" ADD CONSTRAINT "customer_agents_active_version_fk" FOREIGN KEY ("workspace_id","id","active_version_id") REFERENCES "public"."customer_agent_versions"("workspace_id","agent_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD CONSTRAINT "customer_conversations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD CONSTRAINT "customer_conversations_agent_fk" FOREIGN KEY ("workspace_id","agent_id") REFERENCES "public"."customer_agents"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD CONSTRAINT "customer_conversations_version_fk" FOREIGN KEY ("workspace_id","agent_id","version_id") REFERENCES "public"."customer_agent_versions"("workspace_id","agent_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "customer_agent_proposals_agent_idx" ON "customer_agent_proposals" USING btree ("workspace_id","agent_id","created_at");--> statement-breakpoint
CREATE INDEX "customer_conversations_usage_idx" ON "customer_conversations" USING btree ("workspace_id","channel","created_at");--> statement-breakpoint
CREATE POLICY "customer_action_calls_workspace" ON "customer_action_calls" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("customer_action_calls"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("customer_action_calls"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "customer_agent_proposals_workspace" ON "customer_agent_proposals" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("customer_agent_proposals"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("customer_agent_proposals"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "customer_agent_versions_workspace" ON "customer_agent_versions" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("customer_agent_versions"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("customer_agent_versions"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "customer_agents_workspace" ON "customer_agents" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("customer_agents"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("customer_agents"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "customer_conversations_workspace" ON "customer_conversations" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("customer_conversations"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("customer_conversations"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);