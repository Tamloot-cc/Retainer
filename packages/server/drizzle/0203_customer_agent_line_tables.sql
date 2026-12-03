CREATE TABLE "customer_agent_lines" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"number_id" uuid,
	"slug" text,
	"detached_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_agent_lines_ws_id_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "customer_agent_lines_slug_uq" UNIQUE("slug"),
	CONSTRAINT "customer_agent_lines_address" CHECK (num_nonnulls("customer_agent_lines"."number_id", "customer_agent_lines"."slug") = 1)
);
--> statement-breakpoint
ALTER TABLE "customer_agent_lines" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "customer_messages" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"provider_message_id" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"text" text,
	"reply" text,
	"attachment" boolean DEFAULT false NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"due_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"generation" integer DEFAULT 0 NOT NULL,
	"response_attempts" integer DEFAULT 0 NOT NULL,
	"delivery_attempts" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "customer_messages_provider_uq" UNIQUE("provider","provider_message_id"),
	CONSTRAINT "customer_messages_status" CHECK ("customer_messages"."status" in ('queued','processing','reply_ready','sending','sent','failed','uncertain','expired'))
);
--> statement-breakpoint
ALTER TABLE "customer_messages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "customer_numbers" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"number" text NOT NULL,
	"provider" text NOT NULL,
	"provider_id" text NOT NULL,
	"whatsapp" boolean DEFAULT false NOT NULL,
	"unassigned_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_numbers_ws_id_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "customer_numbers_e164" CHECK ("customer_numbers"."number" ~ '^[+][1-9][0-9]{7,14}$')
);
--> statement-breakpoint
ALTER TABLE "customer_numbers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD COLUMN "line_id" uuid;--> statement-breakpoint
ALTER TABLE "customer_agent_lines" ADD CONSTRAINT "customer_agent_lines_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_agent_lines" ADD CONSTRAINT "customer_agent_lines_agent_fk" FOREIGN KEY ("workspace_id","agent_id") REFERENCES "public"."customer_agents"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_agent_lines" ADD CONSTRAINT "customer_agent_lines_number_fk" FOREIGN KEY ("workspace_id","number_id") REFERENCES "public"."customer_numbers"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_messages" ADD CONSTRAINT "customer_messages_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_messages" ADD CONSTRAINT "customer_messages_conversation_fk" FOREIGN KEY ("workspace_id","conversation_id") REFERENCES "public"."customer_conversations"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_numbers" ADD CONSTRAINT "customer_numbers_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "customer_agent_lines_number_uq" ON "customer_agent_lines" USING btree ("number_id") WHERE "customer_agent_lines"."detached_at" is null;--> statement-breakpoint
CREATE INDEX "customer_agent_lines_agent_idx" ON "customer_agent_lines" USING btree ("workspace_id","agent_id");--> statement-breakpoint
CREATE INDEX "customer_agent_lines_number_idx" ON "customer_agent_lines" USING btree ("workspace_id","number_id");--> statement-breakpoint
CREATE INDEX "customer_messages_conversation_idx" ON "customer_messages" USING btree ("workspace_id","conversation_id","received_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "customer_numbers_assigned_uq" ON "customer_numbers" USING btree ("number") WHERE "customer_numbers"."unassigned_at" is null;--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD CONSTRAINT "customer_conversations_line_fk" FOREIGN KEY ("workspace_id","line_id") REFERENCES "public"."customer_agent_lines"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "customer_conversations_line_idx" ON "customer_conversations" USING btree ("workspace_id","line_id");--> statement-breakpoint
CREATE POLICY "customer_agent_lines_workspace" ON "customer_agent_lines" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("customer_agent_lines"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("customer_agent_lines"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "customer_messages_workspace" ON "customer_messages" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("customer_messages"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("customer_messages"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "customer_numbers_workspace" ON "customer_numbers" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("customer_numbers"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("customer_numbers"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);