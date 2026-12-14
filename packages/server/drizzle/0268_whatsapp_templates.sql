CREATE TABLE "whatsapp_templates" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"sid" text NOT NULL,
	"content" jsonb NOT NULL,
	"created_by" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "whatsapp_templates_workspace_id_sid_unique" UNIQUE("workspace_id","sid")
);
--> statement-breakpoint
ALTER TABLE "whatsapp_templates" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "job_actions" DROP CONSTRAINT "job_action_kind";--> statement-breakpoint
ALTER TABLE "whatsapp_templates" ADD CONSTRAINT "whatsapp_templates_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_actions" ADD CONSTRAINT "job_action_kind" CHECK ("job_actions"."kind" in ('record_write','model','tool','agent_call','call','whatsapp'));--> statement-breakpoint
CREATE POLICY "whatsapp_templates_workspace" ON "whatsapp_templates" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("whatsapp_templates"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("whatsapp_templates"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);