ALTER TABLE "job_triggers" DROP CONSTRAINT "job_trigger_mode";--> statement-breakpoint
ALTER TABLE "job_threads" ALTER COLUMN "first_action_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "job_trigger_occurrences" ALTER COLUMN "focus_record_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "job_actions" ADD COLUMN "picked_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "job_plan_versions" ADD COLUMN "member_user_id" uuid;--> statement-breakpoint
ALTER TABLE "job_plans" ADD COLUMN "pending_version_id" uuid;--> statement-breakpoint
ALTER TABLE "job_threads" ADD COLUMN "account_binding" jsonb;--> statement-breakpoint
ALTER TABLE "job_triggers" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "job_triggers" ADD COLUMN "action" jsonb;--> statement-breakpoint
ALTER TABLE "job_triggers" ADD COLUMN "enabled_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL;--> statement-breakpoint
ALTER TABLE "job_plans" ADD CONSTRAINT "job_plans_pending_version_fk" FOREIGN KEY ("workspace_id","id","pending_version_id") REFERENCES "public"."job_plan_versions"("workspace_id","plan_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_threads" ADD CONSTRAINT "job_threads_job_fk" FOREIGN KEY ("workspace_id","job_id") REFERENCES "public"."jobs"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "job_actions_waiting_function_idx" ON "job_actions" USING btree ("workspace_id","dispatch_at") WHERE "job_actions"."kind"='function' and "job_actions"."status"='pending' and "job_actions"."dispatch_state"='submitted' and "job_actions"."picked_up_at" is null;--> statement-breakpoint
CREATE INDEX "job_plans_pending_version_idx" ON "job_plans" USING btree ("pending_version_id") WHERE "job_plans"."pending_version_id" is not null;--> statement-breakpoint
CREATE INDEX "job_threads_job_idx" ON "job_threads" USING btree ("job_id");--> statement-breakpoint
CREATE UNIQUE INDEX "job_triggers_email_uq" ON "job_triggers" USING btree ("workspace_id") WHERE "job_triggers"."source_kind"='email' and "job_triggers"."status"='enabled';--> statement-breakpoint
CREATE UNIQUE INDEX "job_triggers_name_uq" ON "job_triggers" USING btree ("workspace_id","plan_id","name") WHERE "job_triggers"."name" is not null and "job_triggers"."status"<>'disabled';--> statement-breakpoint
ALTER TABLE "job_plans" ADD CONSTRAINT "job_plans_pending_version" CHECK ("job_plans"."pending_version_id" is null or "job_plans"."kind"='agent');--> statement-breakpoint
ALTER TABLE "job_threads" ADD CONSTRAINT "job_thread_origin" CHECK ("job_threads"."first_action_id" is not null or "job_threads"."account_binding" is not null);--> statement-breakpoint
ALTER TABLE "job_trigger_occurrences" ADD CONSTRAINT "job_occurrence_subject" CHECK ("job_trigger_occurrences"."focus_record_id" is not null or "job_trigger_occurrences"."event_id" is not null);--> statement-breakpoint
ALTER TABLE "job_triggers" ADD CONSTRAINT "job_trigger_named" CHECK (("job_triggers"."name" is null)=("job_triggers"."action" is null));--> statement-breakpoint
ALTER TABLE "job_triggers" ADD CONSTRAINT "job_trigger_mode" CHECK (("job_triggers"."action" is not null and "job_triggers"."mode"='start' and "job_triggers"."key_mode" in ('record','occurrence')
      and "job_triggers"."source_kind" in ('record_change','schedule','email')
      and ("job_triggers"."source_kind"<>'email' or "job_triggers"."key_mode"='occurrence'))
    or "job_triggers"."action" is null and (("job_triggers"."mode"='wake' and "job_triggers"."source_kind"='record_event' and "job_triggers"."key_mode" is null)
    or ("job_triggers"."mode"='start' and "job_triggers"."key_mode" is not null and
    (("job_triggers"."source_kind"='schedule' and "job_triggers"."key_mode"=case when "job_triggers"."source_spec" ? 'records' then 'record' else 'occurrence' end)
      or ("job_triggers"."source_kind"='record_change' and "job_triggers"."key_mode" in ('record','occurrence'))
      or ("job_triggers"."source_kind" in ('record_event','inbound_call') and "job_triggers"."key_mode"='record' and "job_triggers"."source_spec" ? 'focus')))));