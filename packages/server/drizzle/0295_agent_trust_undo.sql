CREATE TABLE "saved_item_undos" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"item_id" uuid NOT NULL,
	"name" text NOT NULL,
	"before" jsonb,
	"after" timestamp with time zone,
	"actor" jsonb NOT NULL,
	"person_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"undone_at" timestamp with time zone,
	CONSTRAINT "saved_item_undos_kind" CHECK ("saved_item_undos"."kind" in ('view', 'dashboard'))
);
--> statement-breakpoint
ALTER TABLE "saved_item_undos" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "cli_approvals" ADD COLUMN "ends_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "cli_approvals" ADD COLUMN "bundle_id" uuid;--> statement-breakpoint
ALTER TABLE "saved_item_undos" ADD CONSTRAINT "saved_item_undos_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_item_undos" ADD CONSTRAINT "saved_item_undos_person_id_users_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "saved_item_undos_item_idx" ON "saved_item_undos" USING btree ("workspace_id","kind","item_id");--> statement-breakpoint
CREATE INDEX "saved_item_undos_created_idx" ON "saved_item_undos" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "saved_item_undos_person_idx" ON "saved_item_undos" USING btree ("person_id");--> statement-breakpoint
CREATE INDEX "cli_approvals_bundle_idx" ON "cli_approvals" USING btree ("bundle_id") WHERE "cli_approvals"."bundle_id" is not null;--> statement-breakpoint
CREATE POLICY "saved_item_undos_workspace" ON "saved_item_undos" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("saved_item_undos"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("saved_item_undos"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);