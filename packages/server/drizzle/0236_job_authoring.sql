CREATE TABLE "job_drafts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"plan_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"prepared_by" jsonb NOT NULL,
	"member_id" uuid NOT NULL,
	"identity" text NOT NULL,
	"base_version_id" uuid,
	"creates_plan" boolean NOT NULL,
	"predecessor_id" uuid,
	"prepare_key" text,
	"prepare_hash" text,
	"start_request_id" uuid,
	"start_input" jsonb,
	"focus_record_id" uuid,
	"started_job_id" uuid,
	"proposed_triggers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"applied_triggers" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_drafts_version_id_workspace_id_unique" UNIQUE("version_id","workspace_id"),
	CONSTRAINT "job_drafts_workspace_id_predecessor_id_unique" UNIQUE("workspace_id","predecessor_id"),
	CONSTRAINT "job_drafts_workspace_id_identity_prepare_key_unique" UNIQUE("workspace_id","identity","prepare_key"),
	CONSTRAINT "job_drafts_start" CHECK (("job_drafts"."start_request_id" is null)=("job_drafts"."start_input" is null) and
        ("job_drafts"."start_request_id" is not null or ("job_drafts"."started_job_id" is null and "job_drafts"."focus_record_id" is null))),
	CONSTRAINT "job_drafts_prepare_key" CHECK (("job_drafts"."prepare_key" is null)=("job_drafts"."prepare_hash" is null))
);
--> statement-breakpoint
ALTER TABLE "job_drafts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "job_previews" ADD COLUMN "oauth_client" text;--> statement-breakpoint
ALTER TABLE "job_drafts" ADD CONSTRAINT "job_drafts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_drafts" ADD CONSTRAINT "job_drafts_version_fk" FOREIGN KEY ("workspace_id","plan_id","version_id") REFERENCES "public"."job_plan_versions"("workspace_id","plan_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "job_drafts_workspace" ON "job_drafts" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("job_drafts"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("job_drafts"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);