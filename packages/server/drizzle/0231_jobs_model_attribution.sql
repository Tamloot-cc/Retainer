ALTER TABLE "ai_usage" DROP CONSTRAINT "ai_usage_kind";--> statement-breakpoint
ALTER TABLE "ai_usage" DROP CONSTRAINT "ai_usage_caller";--> statement-breakpoint
ALTER TABLE "model_calls" DROP CONSTRAINT "model_calls_owner_kind";--> statement-breakpoint
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_kind" CHECK ("ai_usage"."kind" in ('model', 'agent', 'routine', 'customer_agent', 'notes', 'job'));--> statement-breakpoint
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_caller" CHECK (("ai_usage"."kind" = 'notes')
        or ("ai_usage"."kind" = 'customer_agent' and "ai_usage"."customer_conversation_id" is not null)
        or ("ai_usage"."kind" = 'routine' and "ai_usage"."routine_run_id" is not null)
        or ("ai_usage"."kind" = 'agent' and "ai_usage"."agent_session_id" is not null and "ai_usage"."agent_step_id" is not null)
        or ("ai_usage"."kind" = 'model' and "ai_usage"."installation_id" is not null and "ai_usage"."registration_id" is not null
          and "ai_usage"."release_digest" is not null and "ai_usage"."function_id" is not null and "ai_usage"."job_id" is not null)
        or ("ai_usage"."kind" = 'job' and "ai_usage"."job_id" is not null
          and num_nonnulls("ai_usage"."installation_id", "ai_usage"."registration_id", "ai_usage"."release_digest", "ai_usage"."function_id",
            "ai_usage"."routine_id", "ai_usage"."routine_run_id", "ai_usage"."agent_session_id", "ai_usage"."agent_turn_id", "ai_usage"."agent_step_id",
            "ai_usage"."user_id", "ai_usage"."customer_conversation_id", "ai_usage"."recording_id") = 0));--> statement-breakpoint
ALTER TABLE "model_calls" ADD CONSTRAINT "model_calls_owner_kind" CHECK ("model_calls"."owner_kind" in ('routine', 'extension', 'notes')
        or ("model_calls"."owner_kind" = 'job' and num_nonnulls("model_calls"."routine_id", "model_calls"."release_digest", "model_calls"."function_id") = 0));