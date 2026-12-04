ALTER TABLE "ai_usage" DROP CONSTRAINT "ai_usage_kind";--> statement-breakpoint
ALTER TABLE "ai_usage" DROP CONSTRAINT "ai_usage_caller";--> statement-breakpoint
ALTER TABLE "ai_usage" ADD COLUMN "customer_conversation_id" uuid;--> statement-breakpoint
ALTER TABLE "customer_action_calls" ADD COLUMN "job_id" uuid;--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD COLUMN "admission_hash" text;--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD COLUMN "token_hash" text;--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD COLUMN "text_history" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD COLUMN "turns" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_kind" CHECK ("ai_usage"."kind" in ('model', 'agent', 'routine', 'customer_agent'));--> statement-breakpoint
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_caller" CHECK (("ai_usage"."kind" = 'customer_agent' and "ai_usage"."customer_conversation_id" is not null) or ("ai_usage"."kind" = 'routine' and "ai_usage"."routine_run_id" is not null) or ("ai_usage"."kind" = 'agent' and "ai_usage"."agent_session_id" is not null and "ai_usage"."agent_step_id" is not null) or ("ai_usage"."kind" = 'model' and "ai_usage"."installation_id" is not null and "ai_usage"."registration_id" is not null and "ai_usage"."release_digest" is not null and "ai_usage"."function_id" is not null and "ai_usage"."job_id" is not null));