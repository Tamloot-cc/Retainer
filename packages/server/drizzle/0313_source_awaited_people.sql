CREATE TABLE "source_awaited_people" (
	"workspace_id" uuid NOT NULL,
	"installation_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"handle" text NOT NULL,
	"emails" text[] NOT NULL,
	"phones" text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "source_awaited_people_workspace_id_item_id_handle_pk" PRIMARY KEY("workspace_id","item_id","handle")
);
--> statement-breakpoint
ALTER TABLE "source_awaited_people" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "source_awaited_people" ADD CONSTRAINT "source_awaited_people_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_awaited_people" ADD CONSTRAINT "source_awaited_people_binding_fk" FOREIGN KEY ("workspace_id","installation_id","account_id") REFERENCES "public"."source_bindings"("workspace_id","installation_id","account_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_awaited_people" ADD CONSTRAINT "source_awaited_people_item_fk" FOREIGN KEY ("workspace_id","item_id") REFERENCES "public"."source_items"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "source_awaited_people_binding_idx" ON "source_awaited_people" USING btree ("workspace_id","installation_id","account_id");--> statement-breakpoint
CREATE POLICY "source_awaited_people_workspace" ON "source_awaited_people" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("source_awaited_people"."workspace_id"=nullif(current_setting('app.workspace_id',true),'')::uuid) WITH CHECK ("source_awaited_people"."workspace_id"=nullif(current_setting('app.workspace_id',true),'')::uuid);