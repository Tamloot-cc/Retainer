CREATE TABLE "routine_actions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"review_scope" text NOT NULL,
	"preview" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"receipt" jsonb,
	"receipt_expires_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "routine_actions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "routine_actions" ADD CONSTRAINT "routine_actions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "routine_actions_expiry_idx" ON "routine_actions" USING btree (coalesce("receipt_expires_at", "expires_at"));--> statement-breakpoint
CREATE INDEX "routine_actions_workspace_idx" ON "routine_actions" USING btree ("workspace_id");--> statement-breakpoint
CREATE POLICY "routine_actions_workspace" ON "routine_actions" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("routine_actions"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("routine_actions"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);