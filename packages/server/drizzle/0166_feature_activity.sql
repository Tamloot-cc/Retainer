CREATE TABLE "feature_activity" (
	"workspace_id" uuid NOT NULL,
	"feature" text NOT NULL,
	"event" text NOT NULL,
	"event_key" text NOT NULL,
	"chat_id" uuid,
	"target_id" uuid,
	"actor_id" text,
	"has_issues" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "feature_activity_workspace_id_feature_event_event_key_pk" PRIMARY KEY("workspace_id","feature","event","event_key")
);
--> statement-breakpoint
ALTER TABLE "feature_activity" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "feature_activity" ADD CONSTRAINT "feature_activity_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "feature_activity_date_idx" ON "feature_activity" USING btree ("created_at","workspace_id");--> statement-breakpoint
CREATE INDEX "feature_activity_target_idx" ON "feature_activity" USING btree ("workspace_id","feature","event","target_id","created_at");--> statement-breakpoint
CREATE POLICY "feature_activity_workspace" ON "feature_activity" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("feature_activity"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("feature_activity"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);