CREATE TABLE "job_actions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"first_run_id" uuid NOT NULL,
	"intent_key" text NOT NULL,
	"kind" text NOT NULL,
	"operation" text NOT NULL,
	"request_hash" text NOT NULL,
	"request" jsonb NOT NULL,
	"resolved_input" jsonb,
	"account_binding" jsonb,
	"status" text DEFAULT 'pending' NOT NULL,
	"effect_class" text NOT NULL,
	"dispatch_nonce" uuid,
	"dispatch_run_id" uuid,
	"dispatch_fence" bigint,
	"dispatch_state" text DEFAULT 'reserved' NOT NULL,
	"dispatch_at" timestamp with time zone,
	"extension_job_id" uuid,
	"provider_idempotency_key" text,
	"provider_draft_id" text,
	"provider_message_id" text,
	"provider_thread_id" text,
	"result" jsonb,
	"error_code" text,
	"retry_of" uuid,
	"created_by" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "job_actions_workspace_id_job_id_id_unique" UNIQUE("workspace_id","job_id","id"),
	CONSTRAINT "job_actions_workspace_id_job_id_intent_key_unique" UNIQUE("workspace_id","job_id","intent_key"),
	CONSTRAINT "job_actions_workspace_id_job_id_retry_of_unique" UNIQUE("workspace_id","job_id","retry_of"),
	CONSTRAINT "job_actions_extension_job_id_unique" UNIQUE("extension_job_id"),
	CONSTRAINT "job_action_kind" CHECK ("job_actions"."kind" in ('record_write','model','tool','agent_call')),
	CONSTRAINT "job_action_status" CHECK ("job_actions"."status" in ('pending','done','failed','unknown')),
	CONSTRAINT "job_action_dispatch" CHECK (("job_actions"."dispatch_state"='reserved' and "job_actions"."dispatch_nonce" is null) or
    ("job_actions"."dispatch_state"='submitted' and "job_actions"."dispatch_nonce" is not null and "job_actions"."dispatch_run_id" is not null and "job_actions"."dispatch_fence" is not null))
);
--> statement-breakpoint
ALTER TABLE "job_actions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "job_delivery_receipts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"plan_id" uuid NOT NULL,
	"source_kind" text NOT NULL,
	"source_scope" text NOT NULL,
	"source_id" text NOT NULL,
	"request_hash" text NOT NULL,
	"approval_credential_ref" text,
	"disposition" text NOT NULL,
	"result_job_id" uuid,
	"result_action_id" uuid,
	"accepted_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "job_delivery_receipts_workspace_id_plan_id_id_unique" UNIQUE("workspace_id","plan_id","id"),
	CONSTRAINT "job_delivery_receipts_workspace_id_plan_id_source_kind_source_scope_source_id_unique" UNIQUE("workspace_id","plan_id","source_kind","source_scope","source_id"),
	CONSTRAINT "job_receipt_disposition" CHECK ("job_delivery_receipts"."disposition" in ('started','delivered','ignored','active_job_conflict'))
);
--> statement-breakpoint
ALTER TABLE "job_delivery_receipts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "job_inbox" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"plan_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"receipt_id" uuid NOT NULL,
	"seq" bigint NOT NULL,
	"kind" text NOT NULL,
	"payload" jsonb NOT NULL,
	"cause" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"cause_depth" integer DEFAULT 0 NOT NULL,
	"received_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"run_id" uuid,
	"handled_at" timestamp with time zone,
	CONSTRAINT "job_inbox_workspace_id_job_id_seq_unique" UNIQUE("workspace_id","job_id","seq"),
	CONSTRAINT "job_inbox_workspace_id_job_id_receipt_id_unique" UNIQUE("workspace_id","job_id","receipt_id"),
	CONSTRAINT "job_inbox_handled" CHECK ("job_inbox"."handled_at" is null or "job_inbox"."run_id" is not null)
);
--> statement-breakpoint
ALTER TABLE "job_inbox" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "job_plan_versions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"plan_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"goal" text NOT NULL,
	"completion_criteria" text NOT NULL,
	"source" text NOT NULL,
	"source_digest" text NOT NULL,
	"sdk_version" text NOT NULL,
	"input_schema" jsonb NOT NULL,
	"intent_steps" jsonb NOT NULL,
	"grant_ceiling" jsonb NOT NULL,
	"limits" jsonb NOT NULL,
	"validation" jsonb DEFAULT '{"status":"pending"}'::jsonb NOT NULL,
	"consented_by" uuid,
	"consent_digest" text,
	"consented_at" timestamp with time zone,
	"consent_withdrawn_at" timestamp with time zone,
	"approved_by" jsonb,
	"approved_at" timestamp with time zone,
	"withdrawn_by" jsonb,
	"withdrawn_at" timestamp with time zone,
	"created_by" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_plan_versions_workspace_id_plan_id_id_unique" UNIQUE("workspace_id","plan_id","id"),
	CONSTRAINT "job_plan_versions_workspace_id_plan_id_number_unique" UNIQUE("workspace_id","plan_id","number"),
	CONSTRAINT "job_version_number" CHECK ("job_plan_versions"."number">0)
);
--> statement-breakpoint
ALTER TABLE "job_plan_versions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "job_plans" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"owner_user_id" uuid,
	"active_version_id" uuid,
	"feed_position" bigint,
	"feed_error" text,
	"created_by" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_plans_workspace_id_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "job_plans_workspace_id_id_kind_unique" UNIQUE("workspace_id","id","kind"),
	CONSTRAINT "job_plans_kind" CHECK ("job_plans"."kind" in ('shared','one_off') and ("job_plans"."kind"='one_off')=("job_plans"."owner_user_id" is not null)),
	CONSTRAINT "job_plans_status" CHECK ("job_plans"."status" in ('draft','active','archived') and ("job_plans"."status" <> 'active' or "job_plans"."active_version_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "job_plans" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "job_questions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"record_id" uuid,
	"recipient_user_id" uuid NOT NULL,
	"question" text NOT NULL,
	"options" jsonb,
	"answer" jsonb,
	"answered_by" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "job_questions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "job_runs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"state" text NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"fence" bigint DEFAULT 1 NOT NULL,
	"lease_until" timestamp with time zone,
	"effects_until" timestamp with time zone,
	"retry_until" timestamp with time zone NOT NULL,
	"available_at" timestamp with time zone NOT NULL,
	"claimed_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"final_reason" text,
	"timer_at_claim" timestamp with time zone,
	"timer_reason_at_claim" text,
	"notes_at_claim" jsonb NOT NULL,
	"focus_at_claim" uuid,
	"cause" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"cause_depth" integer DEFAULT 0 NOT NULL,
	"reported_ending" jsonb,
	"report_hash" text,
	"settlement_result" jsonb,
	"log_line" text,
	"changed" boolean,
	"failure_code" text,
	CONSTRAINT "job_runs_workspace_id_job_id_id_unique" UNIQUE("workspace_id","job_id","id"),
	CONSTRAINT "job_runs_workspace_id_job_id_number_unique" UNIQUE("workspace_id","job_id","number"),
	CONSTRAINT "job_run_state" CHECK ("job_runs"."state" in ('leased','retry_due','settled','failed','fenced')),
	CONSTRAINT "job_run_lease" CHECK (("job_runs"."state"='leased')=("job_runs"."lease_until" is not null and "job_runs"."effects_until" is not null)),
	CONSTRAINT "job_run_reason" CHECK ("job_runs"."final_reason" in ('time_limit','run_limit'))
);
--> statement-breakpoint
ALTER TABLE "job_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "job_threads" (
	"workspace_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"connection_id" uuid NOT NULL,
	"provider_thread_id" text NOT NULL,
	"job_id" uuid NOT NULL,
	"first_action_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_threads_workspace_id_provider_connection_id_provider_thread_id_pk" PRIMARY KEY("workspace_id","provider","connection_id","provider_thread_id")
);
--> statement-breakpoint
ALTER TABLE "job_threads" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "job_trigger_occurrences" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"plan_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"trigger_id" uuid NOT NULL,
	"focus_record_id" uuid NOT NULL,
	"key_mode" text NOT NULL,
	"cause" jsonb NOT NULL,
	"cause_depth" integer NOT NULL,
	"captured_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"routed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "job_trigger_occurrences" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "job_triggers" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"plan_id" uuid NOT NULL,
	"status" text DEFAULT 'enabled' NOT NULL,
	"mode" text NOT NULL,
	"source_kind" text NOT NULL,
	"source_spec" jsonb NOT NULL,
	"key_mode" text,
	"after_position" bigint,
	"next_tick_at" timestamp with time zone,
	"due_at" timestamp with time zone,
	"blocked_code" text,
	"created_by" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_triggers_workspace_id_plan_id_id_unique" UNIQUE("workspace_id","plan_id","id"),
	CONSTRAINT "job_trigger_status" CHECK ("job_triggers"."status" in ('enabled','disabled','blocked')),
	CONSTRAINT "job_trigger_mode" CHECK (("job_triggers"."mode"='wake' and "job_triggers"."source_kind"='record_event' and "job_triggers"."key_mode" is null)
    or ("job_triggers"."mode"='start' and "job_triggers"."key_mode" is not null and
    (("job_triggers"."source_kind"='schedule' and "job_triggers"."key_mode"='occurrence') or ("job_triggers"."source_kind"='record_change' and "job_triggers"."key_mode" in ('record','occurrence')))))
);
--> statement-breakpoint
ALTER TABLE "job_triggers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"plan_id" uuid NOT NULL,
	"plan_kind" text NOT NULL,
	"version_id" uuid NOT NULL,
	"key_mode" text NOT NULL,
	"focus_record_id" uuid,
	"input" jsonb NOT NULL,
	"state" text NOT NULL,
	"authority" jsonb NOT NULL,
	"started_by" jsonb NOT NULL,
	"started_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"limits" jsonb NOT NULL,
	"runs_started" integer DEFAULT 0 NOT NULL,
	"send_count" integer DEFAULT 0 NOT NULL,
	"failure_streak" integer DEFAULT 0 NOT NULL,
	"final_due_at" timestamp with time zone,
	"final_run_id" uuid,
	"notes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"timer_generation" bigint DEFAULT 0 NOT NULL,
	"timer_at" timestamp with time zone,
	"timer_reason" text,
	"next_run_at" timestamp with time zone,
	"retry_after" timestamp with time zone,
	"next_inbox_seq" bigint DEFAULT 0 NOT NULL,
	"ended_at" timestamp with time zone,
	"outcome" text,
	"state_reason" text,
	CONSTRAINT "jobs_workspace_id_id_unique" UNIQUE("workspace_id","id"),
	CONSTRAINT "jobs_workspace_id_plan_id_id_unique" UNIQUE("workspace_id","plan_id","id"),
	CONSTRAINT "job_state" CHECK ("jobs"."state" in ('running','waiting','needs_you','stuck','done','stopped','expired')),
	CONSTRAINT "job_terminal" CHECK (("jobs"."state" in ('running','waiting','needs_you','stuck'))=("jobs"."ended_at" is null)),
	CONSTRAINT "job_key_mode" CHECK ("jobs"."key_mode"='occurrence' or ("jobs"."key_mode"='record' and "jobs"."focus_record_id" is not null)),
	CONSTRAINT "job_timer_pair" CHECK (("jobs"."timer_at" is null)=("jobs"."timer_reason" is null)),
	CONSTRAINT "job_counters" CHECK ("jobs"."runs_started">=0 and "jobs"."send_count">=0 and "jobs"."failure_streak">=0)
);
--> statement-breakpoint
ALTER TABLE "jobs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "job_actions" ADD CONSTRAINT "job_actions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_actions" ADD CONSTRAINT "job_actions_run_fk" FOREIGN KEY ("workspace_id","job_id","first_run_id") REFERENCES "public"."job_runs"("workspace_id","job_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_actions" ADD CONSTRAINT "job_actions_retry_fk" FOREIGN KEY ("workspace_id","job_id","retry_of") REFERENCES "public"."job_actions"("workspace_id","job_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_delivery_receipts" ADD CONSTRAINT "job_delivery_receipts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_delivery_receipts" ADD CONSTRAINT "job_receipts_plan_fk" FOREIGN KEY ("workspace_id","plan_id") REFERENCES "public"."job_plans"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_delivery_receipts" ADD CONSTRAINT "job_receipts_job_fk" FOREIGN KEY ("workspace_id","plan_id","result_job_id") REFERENCES "public"."jobs"("workspace_id","plan_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_delivery_receipts" ADD CONSTRAINT "job_receipts_action_fk" FOREIGN KEY ("workspace_id","result_job_id","result_action_id") REFERENCES "public"."job_actions"("workspace_id","job_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_inbox" ADD CONSTRAINT "job_inbox_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_inbox" ADD CONSTRAINT "job_inbox_job_fk" FOREIGN KEY ("workspace_id","plan_id","job_id") REFERENCES "public"."jobs"("workspace_id","plan_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_inbox" ADD CONSTRAINT "job_inbox_receipt_fk" FOREIGN KEY ("workspace_id","plan_id","receipt_id") REFERENCES "public"."job_delivery_receipts"("workspace_id","plan_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_inbox" ADD CONSTRAINT "job_inbox_run_fk" FOREIGN KEY ("workspace_id","job_id","run_id") REFERENCES "public"."job_runs"("workspace_id","job_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_plan_versions" ADD CONSTRAINT "job_plan_versions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_plan_versions" ADD CONSTRAINT "job_versions_plan_fk" FOREIGN KEY ("workspace_id","plan_id") REFERENCES "public"."job_plans"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_plans" ADD CONSTRAINT "job_plans_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_plans" ADD CONSTRAINT "job_plans_active_version_fk" FOREIGN KEY ("workspace_id","id","active_version_id") REFERENCES "public"."job_plan_versions"("workspace_id","plan_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_questions" ADD CONSTRAINT "job_questions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_questions" ADD CONSTRAINT "job_questions_job_fk" FOREIGN KEY ("workspace_id","job_id") REFERENCES "public"."jobs"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_questions" ADD CONSTRAINT "job_questions_record_fk" FOREIGN KEY ("workspace_id","record_id") REFERENCES "public"."records"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_runs" ADD CONSTRAINT "job_runs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_runs" ADD CONSTRAINT "job_runs_job_fk" FOREIGN KEY ("workspace_id","job_id") REFERENCES "public"."jobs"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_threads" ADD CONSTRAINT "job_threads_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_threads" ADD CONSTRAINT "job_threads_action_fk" FOREIGN KEY ("workspace_id","job_id","first_action_id") REFERENCES "public"."job_actions"("workspace_id","job_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_trigger_occurrences" ADD CONSTRAINT "job_trigger_occurrences_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_trigger_occurrences" ADD CONSTRAINT "job_occurrences_version_fk" FOREIGN KEY ("workspace_id","plan_id","version_id") REFERENCES "public"."job_plan_versions"("workspace_id","plan_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_trigger_occurrences" ADD CONSTRAINT "job_occurrences_trigger_fk" FOREIGN KEY ("workspace_id","plan_id","trigger_id") REFERENCES "public"."job_triggers"("workspace_id","plan_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_triggers" ADD CONSTRAINT "job_triggers_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_triggers" ADD CONSTRAINT "job_triggers_plan_fk" FOREIGN KEY ("workspace_id","plan_id") REFERENCES "public"."job_plans"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_plan_fk" FOREIGN KEY ("workspace_id","plan_id","plan_kind") REFERENCES "public"."job_plans"("workspace_id","id","kind") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_version_fk" FOREIGN KEY ("workspace_id","plan_id","version_id") REFERENCES "public"."job_plan_versions"("workspace_id","plan_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_focus_fk" FOREIGN KEY ("workspace_id","focus_record_id") REFERENCES "public"."records"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_final_run_fk" FOREIGN KEY ("workspace_id","id","final_run_id") REFERENCES "public"."job_runs"("workspace_id","job_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "job_inbox_pending_idx" ON "job_inbox" USING btree ("workspace_id","job_id","seq") WHERE "job_inbox"."handled_at" is null and "job_inbox"."run_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "job_questions_open_uq" ON "job_questions" USING btree ("workspace_id","job_id") WHERE "job_questions"."closed_at" is null;--> statement-breakpoint
CREATE INDEX "job_questions_recipient_idx" ON "job_questions" USING btree ("workspace_id","recipient_user_id","created_at","id") WHERE "job_questions"."closed_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "job_runs_open_uq" ON "job_runs" USING btree ("workspace_id","job_id") WHERE "job_runs"."state" in ('leased','retry_due');--> statement-breakpoint
CREATE INDEX "job_runs_lease_idx" ON "job_runs" USING btree ("workspace_id","lease_until","job_id") WHERE "job_runs"."state"='leased';--> statement-breakpoint
CREATE INDEX "job_occurrences_due_idx" ON "job_trigger_occurrences" USING btree ("workspace_id","captured_at","id") WHERE "job_trigger_occurrences"."routed_at" is null;--> statement-breakpoint
CREATE INDEX "job_triggers_due_idx" ON "job_triggers" USING btree ("workspace_id","due_at") WHERE "job_triggers"."status"='enabled' and "job_triggers"."due_at" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_live_focus_uq" ON "jobs" USING btree ("workspace_id","plan_id","focus_record_id") WHERE "jobs"."key_mode"='record' and "jobs"."state" in ('running','waiting','needs_you','stuck');--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_one_off_plan_uq" ON "jobs" USING btree ("workspace_id","plan_id") WHERE "jobs"."plan_kind"='one_off';--> statement-breakpoint
CREATE INDEX "jobs_focus_idx" ON "jobs" USING btree ("workspace_id","focus_record_id","id");--> statement-breakpoint
CREATE INDEX "jobs_ready_idx" ON "jobs" USING btree ("workspace_id","next_run_at","id") WHERE "jobs"."next_run_at" is not null;--> statement-breakpoint
CREATE INDEX "jobs_timer_idx" ON "jobs" USING btree ("workspace_id","timer_at","id") WHERE "jobs"."timer_at" is not null;--> statement-breakpoint
CREATE INDEX "jobs_expiry_idx" ON "jobs" USING btree ("workspace_id","expires_at","id") WHERE "jobs"."state" in ('running','waiting','needs_you','stuck');--> statement-breakpoint
CREATE POLICY "job_actions_workspace" ON "job_actions" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("job_actions"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("job_actions"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "job_receipts_workspace" ON "job_delivery_receipts" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("job_delivery_receipts"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("job_delivery_receipts"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "job_inbox_workspace" ON "job_inbox" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("job_inbox"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("job_inbox"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "job_versions_workspace" ON "job_plan_versions" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("job_plan_versions"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("job_plan_versions"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "job_plans_workspace" ON "job_plans" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("job_plans"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("job_plans"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "job_questions_workspace" ON "job_questions" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("job_questions"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("job_questions"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "job_runs_workspace" ON "job_runs" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("job_runs"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("job_runs"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "job_threads_workspace" ON "job_threads" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("job_threads"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("job_threads"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "job_occurrences_workspace" ON "job_trigger_occurrences" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("job_trigger_occurrences"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("job_trigger_occurrences"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "job_triggers_workspace" ON "job_triggers" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("job_triggers"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("job_triggers"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "jobs_workspace" ON "jobs" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("jobs"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("jobs"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);