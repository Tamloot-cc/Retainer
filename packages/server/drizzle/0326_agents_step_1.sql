CREATE TABLE "job_decisions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"message" text,
	"ending" jsonb,
	"inbox_seq" bigint NOT NULL,
	"request_hash" text NOT NULL,
	"usage" jsonb,
	"model_usd" numeric(12, 6) DEFAULT '0' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_decisions_workspace_id_job_id_id_unique" UNIQUE("workspace_id","job_id","id"),
	CONSTRAINT "job_decisions_workspace_id_run_id_number_unique" UNIQUE("workspace_id","run_id","number"),
	CONSTRAINT "job_decision_number" CHECK ("job_decisions"."number">0 and "job_decisions"."model_usd">=0)
);
--> statement-breakpoint
ALTER TABLE "job_decisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "job_wakeups" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"action_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cancelled_at" timestamp with time zone,
	"fired_at" timestamp with time zone,
	CONSTRAINT "job_wakeups_workspace_id_job_id_id_unique" UNIQUE("workspace_id","job_id","id"),
	CONSTRAINT "job_wakeups_workspace_id_action_id_unique" UNIQUE("workspace_id","action_id"),
	CONSTRAINT "job_wakeup_end" CHECK ("job_wakeups"."cancelled_at" is null or "job_wakeups"."fired_at" is null),
	CONSTRAINT "job_wakeup_reason" CHECK (char_length("job_wakeups"."reason") between 1 and 4000)
);
--> statement-breakpoint
ALTER TABLE "job_wakeups" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "job_watches" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"record_id" uuid NOT NULL,
	"condition" jsonb,
	"seen_change_id" bigint NOT NULL,
	"reason" text NOT NULL,
	"action_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cancelled_at" timestamp with time zone,
	"fired_at" timestamp with time zone,
	CONSTRAINT "job_watches_workspace_id_job_id_id_unique" UNIQUE("workspace_id","job_id","id"),
	CONSTRAINT "job_watches_workspace_id_action_id_unique" UNIQUE("workspace_id","action_id"),
	CONSTRAINT "job_watch_end" CHECK ("job_watches"."cancelled_at" is null or "job_watches"."fired_at" is null),
	CONSTRAINT "job_watch_reason" CHECK (char_length("job_watches"."reason") between 1 and 4000)
);
--> statement-breakpoint
ALTER TABLE "job_watches" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "job_actions" DROP CONSTRAINT "job_action_kind";--> statement-breakpoint
ALTER TABLE "job_plans" DROP CONSTRAINT "job_plans_kind";--> statement-breakpoint
ALTER TABLE "job_plans" DROP CONSTRAINT "job_plans_status";--> statement-breakpoint
ALTER TABLE "job_plan_versions" ALTER COLUMN "source" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "job_plan_versions" ALTER COLUMN "source_digest" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "job_plan_versions" ALTER COLUMN "sdk_version" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "job_plan_versions" ALTER COLUMN "intent_steps" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "job_actions" ADD COLUMN "decision_id" uuid;--> statement-breakpoint
ALTER TABLE "job_actions" ADD COLUMN "position" integer;--> statement-breakpoint
ALTER TABLE "job_actions" ADD COLUMN "parent_id" uuid;--> statement-breakpoint
ALTER TABLE "job_actions" ADD COLUMN "step" text;--> statement-breakpoint
ALTER TABLE "job_actions" ADD COLUMN "targets" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "job_actions" ADD COLUMN "tool" text;--> statement-breakpoint
ALTER TABLE "job_actions" ADD COLUMN "tool_call_id" text;--> statement-breakpoint
ALTER TABLE "job_plan_versions" ADD COLUMN "definition" jsonb;--> statement-breakpoint
ALTER TABLE "job_runs" ADD COLUMN "model_answers" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "job_runs" ADD COLUMN "model_usd" numeric(12, 6) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "job_runs" ADD COLUMN "seen_changes" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "job_decisions" ADD CONSTRAINT "job_decisions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_decisions" ADD CONSTRAINT "job_decisions_run_fk" FOREIGN KEY ("workspace_id","job_id","run_id") REFERENCES "public"."job_runs"("workspace_id","job_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_wakeups" ADD CONSTRAINT "job_wakeups_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_wakeups" ADD CONSTRAINT "job_wakeups_job_fk" FOREIGN KEY ("workspace_id","job_id") REFERENCES "public"."jobs"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_watches" ADD CONSTRAINT "job_watches_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_watches" ADD CONSTRAINT "job_watches_job_fk" FOREIGN KEY ("workspace_id","job_id") REFERENCES "public"."jobs"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_watches" ADD CONSTRAINT "job_watches_record_fk" FOREIGN KEY ("workspace_id","record_id") REFERENCES "public"."records"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "job_decisions_run_idx" ON "job_decisions" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "job_wakeups_pending_idx" ON "job_wakeups" USING btree ("workspace_id","job_id","at") WHERE "job_wakeups"."cancelled_at" is null and "job_wakeups"."fired_at" is null;--> statement-breakpoint
CREATE INDEX "job_watches_job_idx" ON "job_watches" USING btree ("workspace_id","job_id");--> statement-breakpoint
CREATE INDEX "job_watches_pending_idx" ON "job_watches" USING btree ("workspace_id","record_id") WHERE "job_watches"."cancelled_at" is null and "job_watches"."fired_at" is null;--> statement-breakpoint
ALTER TABLE "job_actions" ADD CONSTRAINT "job_actions_decision_fk" FOREIGN KEY ("workspace_id","job_id","decision_id") REFERENCES "public"."job_decisions"("workspace_id","job_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_actions" ADD CONSTRAINT "job_actions_parent_fk" FOREIGN KEY ("workspace_id","job_id","parent_id") REFERENCES "public"."job_actions"("workspace_id","job_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "job_actions_decision_idx" ON "job_actions" USING btree ("decision_id","position") WHERE "job_actions"."decision_id" is not null;--> statement-breakpoint
CREATE INDEX "job_actions_parent_idx" ON "job_actions" USING btree ("parent_id") WHERE "job_actions"."parent_id" is not null;--> statement-breakpoint
ALTER TABLE "job_actions" ADD CONSTRAINT "job_action_origin" CHECK (("job_actions"."decision_id" is null)=("job_actions"."position" is null) and
        ("job_actions"."parent_id" is null)=("job_actions"."step" is null) and
        num_nonnulls("job_actions"."decision_id","job_actions"."parent_id","job_actions"."retry_of")<=1);--> statement-breakpoint
ALTER TABLE "job_actions" ADD CONSTRAINT "job_action_kind" CHECK ("job_actions"."kind" in ('record_write','model','tool','agent_call','call','whatsapp','page_link','function','agent_tool'));--> statement-breakpoint
ALTER TABLE "job_plan_versions" ADD CONSTRAINT "job_version_runs" CHECK (num_nonnulls("job_plan_versions"."source","job_plan_versions"."source_digest","job_plan_versions"."sdk_version","job_plan_versions"."intent_steps")
        =case when "job_plan_versions"."definition" is null then 4 else 0 end);--> statement-breakpoint
ALTER TABLE "job_plans" ADD CONSTRAINT "job_plans_kind" CHECK ("job_plans"."kind" in ('shared','one_off','agent') and ("job_plans"."kind"='one_off')=("job_plans"."owner_user_id" is not null));--> statement-breakpoint
ALTER TABLE "job_plans" ADD CONSTRAINT "job_plans_status" CHECK ("job_plans"."status" in ('draft','active','paused','archived')
        and ("job_plans"."status" not in ('active','paused') or "job_plans"."active_version_id" is not null)
        and ("job_plans"."status"<>'paused' or "job_plans"."kind" in ('shared','agent')));--> statement-breakpoint
ALTER TABLE "job_runs" ADD CONSTRAINT "job_run_model" CHECK ("job_runs"."model_answers">=0 and "job_runs"."model_usd">=0);--> statement-breakpoint
CREATE POLICY "job_decisions_workspace" ON "job_decisions" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("job_decisions"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("job_decisions"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "job_wakeups_workspace" ON "job_wakeups" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("job_wakeups"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("job_wakeups"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "job_watches_workspace" ON "job_watches" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("job_watches"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("job_watches"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);