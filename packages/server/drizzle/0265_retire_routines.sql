DROP POLICY "agent_requests_workspace" ON "agent_requests" CASCADE;--> statement-breakpoint
DROP TABLE "agent_requests" CASCADE;--> statement-breakpoint
DROP POLICY "routine_actions_workspace" ON "routine_actions" CASCADE;--> statement-breakpoint
DROP TABLE "routine_actions" CASCADE;--> statement-breakpoint
DROP POLICY "routine_enrollment_log_workspace" ON "routine_enrollment_log" CASCADE;--> statement-breakpoint
DROP TABLE "routine_enrollment_log" CASCADE;--> statement-breakpoint
DROP POLICY "routine_enrollments_workspace" ON "routine_enrollments" CASCADE;--> statement-breakpoint
DROP TABLE "routine_enrollments" CASCADE;--> statement-breakpoint
DROP POLICY "routine_firings_workspace" ON "routine_firings" CASCADE;--> statement-breakpoint
DROP TABLE "routine_firings" CASCADE;--> statement-breakpoint
DROP POLICY "routine_run_results_workspace" ON "routine_run_results" CASCADE;--> statement-breakpoint
DROP TABLE "routine_run_results" CASCADE;--> statement-breakpoint
DROP POLICY "routine_runs_workspace" ON "routine_runs" CASCADE;--> statement-breakpoint
DROP TABLE "routine_runs" CASCADE;--> statement-breakpoint
DROP POLICY "routine_sources_workspace" ON "routine_sources" CASCADE;--> statement-breakpoint
DROP TABLE "routine_sources" CASCADE;--> statement-breakpoint
DROP POLICY "routine_versions_workspace" ON "routine_versions" CASCADE;--> statement-breakpoint
DROP TABLE "routine_versions" CASCADE;--> statement-breakpoint
DROP POLICY "routines_workspace" ON "routines" CASCADE;--> statement-breakpoint
DROP TABLE "routines" CASCADE;--> statement-breakpoint
ALTER TABLE "routine_model_days" RENAME TO "job_model_days";--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_caller_kind";--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP CONSTRAINT "agent_tasks_caller";--> statement-breakpoint
ALTER TABLE "ai_usage" DROP CONSTRAINT "ai_usage_kind";--> statement-breakpoint
ALTER TABLE "ai_usage" DROP CONSTRAINT "ai_usage_caller";--> statement-breakpoint
ALTER TABLE "extension_jobs" DROP CONSTRAINT "extension_jobs_tool_caller";--> statement-breakpoint
ALTER TABLE "model_calls" DROP CONSTRAINT "model_calls_owner_kind";--> statement-breakpoint
ALTER TABLE "job_model_days" DROP CONSTRAINT "routine_model_days_count";--> statement-breakpoint
ALTER TABLE "job_model_days" DROP CONSTRAINT "routine_model_days_workspace_id_workspaces_id_fk";
--> statement-breakpoint
DROP INDEX "agent_tasks_run_idx";--> statement-breakpoint
DROP INDEX "ai_usage_routine_idx";--> statement-breakpoint
ALTER TABLE "job_model_days" DROP CONSTRAINT "routine_model_days_workspace_id_day_pk";--> statement-breakpoint
ALTER TABLE "job_model_days" ADD CONSTRAINT "job_model_days_workspace_id_day_pk" PRIMARY KEY("workspace_id","day");--> statement-breakpoint
ALTER TABLE "job_model_days" ADD CONSTRAINT "job_model_days_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP COLUMN "routine_run_id";--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP COLUMN "routine_id";--> statement-breakpoint
ALTER TABLE "agent_tasks" DROP COLUMN "position";--> statement-breakpoint
ALTER TABLE "ai_usage" DROP COLUMN "routine_id";--> statement-breakpoint
ALTER TABLE "ai_usage" DROP COLUMN "routine_run_id";--> statement-breakpoint
ALTER TABLE "extension_jobs" DROP COLUMN "caller_run_id";--> statement-breakpoint
ALTER TABLE "model_calls" DROP COLUMN "routine_id";--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_caller_kind" CHECK ("agent_tasks"."caller_kind" in ('extension', 'job'));--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD CONSTRAINT "agent_tasks_caller" CHECK ((
        "agent_tasks"."job_action_id" is null and "agent_tasks"."job_run_id" is null
        and "agent_tasks"."job_fence" is null and "agent_tasks"."job_dispatch_nonce" is null
          and (("agent_tasks"."caller_kind" = 'extension' and "agent_tasks"."extension_job_id" is not null and "agent_tasks"."installation_id" is not null))
      ) or (
        "agent_tasks"."caller_kind" = 'job' and "agent_tasks"."mode" = 'run'
        and "agent_tasks"."job_action_id" is not null and "agent_tasks"."job_run_id" is not null
        and "agent_tasks"."job_fence" is not null and "agent_tasks"."job_fence" > 0 and "agent_tasks"."job_dispatch_nonce" is not null
        and "agent_tasks"."extension_job_id" is null and "agent_tasks"."installation_id" is null
      ));--> statement-breakpoint
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_kind" CHECK ("ai_usage"."kind" in ('model', 'agent', 'voice_agent', 'notes', 'job'));--> statement-breakpoint
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_caller" CHECK (("ai_usage"."kind" = 'notes')
        or ("ai_usage"."kind" = 'voice_agent' and "ai_usage"."customer_conversation_id" is not null)
        or ("ai_usage"."kind" = 'agent' and "ai_usage"."agent_session_id" is not null and "ai_usage"."agent_step_id" is not null)
        or ("ai_usage"."kind" = 'model' and "ai_usage"."installation_id" is not null and "ai_usage"."registration_id" is not null
          and "ai_usage"."release_digest" is not null and "ai_usage"."function_id" is not null and "ai_usage"."job_id" is not null)
        or ("ai_usage"."kind" = 'job' and "ai_usage"."job_id" is not null
          and num_nonnulls("ai_usage"."installation_id", "ai_usage"."registration_id", "ai_usage"."release_digest", "ai_usage"."function_id",
            "ai_usage"."agent_session_id", "ai_usage"."agent_turn_id", "ai_usage"."agent_step_id",
            "ai_usage"."user_id", "ai_usage"."customer_conversation_id", "ai_usage"."recording_id") = 0));--> statement-breakpoint
ALTER TABLE "extension_jobs" ADD CONSTRAINT "extension_jobs_tool_caller" CHECK ("extension_jobs"."trigger_kind" = 'tool' or ("extension_jobs"."output" is null and "extension_jobs"."caller_user_id" is null));--> statement-breakpoint
ALTER TABLE "model_calls" ADD CONSTRAINT "model_calls_owner_kind" CHECK ("model_calls"."owner_kind" in ('extension', 'notes')
        or ("model_calls"."owner_kind" = 'job' and num_nonnulls("model_calls"."release_digest", "model_calls"."function_id") = 0));--> statement-breakpoint
ALTER TABLE "job_model_days" ADD CONSTRAINT "job_model_days_count" CHECK ("job_model_days"."count" >= 0);--> statement-breakpoint
ALTER POLICY "routine_model_days_workspace" ON "job_model_days" RENAME TO "job_model_days_workspace";