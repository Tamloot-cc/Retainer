CREATE TABLE "feature_build_drafts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"chat_id" uuid,
	"series_id" uuid NOT NULL,
	"feature" text NOT NULL,
	"review_scope" text NOT NULL,
	"preparing_actor" jsonb NOT NULL,
	"title" text NOT NULL,
	"definition" jsonb,
	"target" jsonb,
	"receipt" jsonb,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "feature_build_drafts_ws_id_uq" UNIQUE("workspace_id","id")
);
--> statement-breakpoint
ALTER TABLE "feature_build_drafts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "feature_build_drafts" ADD CONSTRAINT "feature_build_drafts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feature_build_drafts" ADD CONSTRAINT "feature_build_drafts_chat_fk" FOREIGN KEY ("workspace_id","chat_id") REFERENCES "public"."agent_sessions"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feature_build_drafts" ADD CONSTRAINT "feature_build_drafts_series_fk" FOREIGN KEY ("workspace_id","series_id") REFERENCES "public"."feature_build_drafts"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "feature_build_drafts_series_idx" ON "feature_build_drafts" USING btree ("workspace_id","series_id");--> statement-breakpoint
CREATE INDEX "feature_build_drafts_chat_idx" ON "feature_build_drafts" USING btree ("workspace_id","chat_id");--> statement-breakpoint
CREATE INDEX "feature_build_drafts_expiry_idx" ON "feature_build_drafts" USING btree ("expires_at") WHERE "feature_build_drafts"."chat_id" is null;--> statement-breakpoint
CREATE POLICY "feature_build_drafts_workspace" ON "feature_build_drafts" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("feature_build_drafts"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("feature_build_drafts"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);