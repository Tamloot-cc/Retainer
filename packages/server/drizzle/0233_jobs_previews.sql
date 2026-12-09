CREATE TABLE "job_previews" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"plan_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"requester_id" uuid NOT NULL,
	"focus_record_id" uuid,
	"input" jsonb,
	"permissions" jsonb NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"evidence" jsonb,
	"problems" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"attempt_id" uuid,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_previews_status" CHECK ("job_previews"."status" in ('queued','running','complete','incomplete','failed')),
	CONSTRAINT "job_previews_pending" CHECK (("job_previews"."status" in ('queued','running'))=("job_previews"."input" is not null)),
	CONSTRAINT "job_previews_lease" CHECK (("job_previews"."status"='running')=("job_previews"."attempt_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "job_previews" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "job_previews" ADD CONSTRAINT "job_previews_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_previews" ADD CONSTRAINT "job_previews_version_fk" FOREIGN KEY ("workspace_id","plan_id","version_id") REFERENCES "public"."job_plan_versions"("workspace_id","plan_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "job_previews_due_idx" ON "job_previews" USING btree ("available_at","workspace_id") WHERE "job_previews"."status" in ('queued','running');--> statement-breakpoint
CREATE POLICY "job_previews_workspace" ON "job_previews" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("job_previews"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("job_previews"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);