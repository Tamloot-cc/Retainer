CREATE TABLE "job_sweeps" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"plan_id" uuid NOT NULL,
	"trigger_id" uuid NOT NULL,
	"tick_at" timestamp with time zone NOT NULL,
	"cursor" uuid,
	"matched" integer DEFAULT 0 NOT NULL,
	"started" integer DEFAULT 0 NOT NULL,
	"skipped_live" integer DEFAULT 0 NOT NULL,
	"skipped_stop" integer DEFAULT 0 NOT NULL,
	"skipped_reentry" integer DEFAULT 0 NOT NULL,
	"capped" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "job_sweeps_workspace_id_plan_id_trigger_id_tick_at_unique" UNIQUE("workspace_id","plan_id","trigger_id","tick_at"),
	CONSTRAINT "job_sweeps_counts" CHECK ("job_sweeps"."matched">=0 and "job_sweeps"."started">=0 and "job_sweeps"."skipped_live">=0 and "job_sweeps"."skipped_stop">=0
        and "job_sweeps"."skipped_reentry">=0 and "job_sweeps"."capped">=0)
);
--> statement-breakpoint
ALTER TABLE "job_sweeps" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "job_triggers" DROP CONSTRAINT "job_trigger_mode";--> statement-breakpoint
ALTER TABLE "job_plan_versions" ADD COLUMN "rules" jsonb;--> statement-breakpoint
ALTER TABLE "job_plans" ADD COLUMN "failed_streak" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "job_plans" ADD COLUMN "paused_reason" text;--> statement-breakpoint
ALTER TABLE "job_runs" ADD COLUMN "version_id" uuid;--> statement-breakpoint
ALTER TABLE "job_trigger_occurrences" ADD COLUMN "event_id" uuid;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "urgent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "job_sweeps" ADD CONSTRAINT "job_sweeps_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_sweeps" ADD CONSTRAINT "job_sweeps_trigger_fk" FOREIGN KEY ("workspace_id","plan_id","trigger_id") REFERENCES "public"."job_triggers"("workspace_id","plan_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "job_sweeps_plan_idx" ON "job_sweeps" USING btree ("workspace_id","plan_id","started_at");--> statement-breakpoint
CREATE INDEX "job_sweeps_open_idx" ON "job_sweeps" USING btree ("workspace_id","started_at") WHERE "job_sweeps"."finished_at" is null;--> statement-breakpoint
ALTER TABLE "job_plans" ADD CONSTRAINT "job_plans_paused_reason" CHECK ("job_plans"."paused_reason" is null or "job_plans"."paused_reason" in ('admin','failures'));--> statement-breakpoint
ALTER TABLE "job_plans" ADD CONSTRAINT "job_plans_failed_streak" CHECK ("job_plans"."failed_streak">=0);--> statement-breakpoint
ALTER TABLE "job_triggers" ADD CONSTRAINT "job_trigger_mode" CHECK (("job_triggers"."mode"='wake' and "job_triggers"."source_kind"='record_event' and "job_triggers"."key_mode" is null)
    or ("job_triggers"."mode"='start' and "job_triggers"."key_mode" is not null and
    (("job_triggers"."source_kind"='schedule' and "job_triggers"."key_mode"=case when "job_triggers"."source_spec" ? 'records' then 'record' else 'occurrence' end)
      or ("job_triggers"."source_kind"='record_change' and "job_triggers"."key_mode" in ('record','occurrence'))
      or ("job_triggers"."source_kind"='record_event' and "job_triggers"."key_mode"='record' and "job_triggers"."source_spec" ? 'focus'))));--> statement-breakpoint
CREATE POLICY "job_sweeps_workspace" ON "job_sweeps" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("job_sweeps"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("job_sweeps"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);