CREATE TABLE "whatsapp_page" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"is_on" boolean NOT NULL,
	"changed_by" jsonb NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "whatsapp_page" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "whatsapp_page" ADD CONSTRAINT "whatsapp_page_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "whatsapp_page_workspace" ON "whatsapp_page" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("whatsapp_page"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("whatsapp_page"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);