ALTER TABLE "ai_usage" DROP CONSTRAINT "ai_usage_kind";--> statement-breakpoint
ALTER TABLE "ai_usage" DROP CONSTRAINT "ai_usage_caller";--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD CONSTRAINT "customer_conversations_agent_fk" FOREIGN KEY ("workspace_id","agent_id") REFERENCES "public"."voice_agents"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD CONSTRAINT "customer_conversations_version_fk" FOREIGN KEY ("workspace_id","agent_id","version_id") REFERENCES "public"."voice_agent_versions"("workspace_id","agent_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD CONSTRAINT "customer_conversations_line_fk" FOREIGN KEY ("workspace_id","line_id") REFERENCES "public"."voice_agent_lines"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voice_agent_lines" ADD CONSTRAINT "voice_agent_lines_agent_fk" FOREIGN KEY ("workspace_id","agent_id") REFERENCES "public"."voice_agents"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voice_agent_proposals" ADD CONSTRAINT "voice_agent_proposals_agent_fk" FOREIGN KEY ("workspace_id","agent_id") REFERENCES "public"."voice_agents"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voice_agent_versions" ADD CONSTRAINT "voice_agent_versions_agent_fk" FOREIGN KEY ("workspace_id","agent_id") REFERENCES "public"."voice_agents"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voice_agents" ADD CONSTRAINT "voice_agents_active_version_fk" FOREIGN KEY ("workspace_id","id","active_version_id") REFERENCES "public"."voice_agent_versions"("workspace_id","agent_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_kind" CHECK ("ai_usage"."kind" in ('model', 'agent', 'routine', 'voice_agent', 'notes', 'job'));--> statement-breakpoint
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_caller" CHECK (("ai_usage"."kind" = 'notes')
        or ("ai_usage"."kind" = 'voice_agent' and "ai_usage"."customer_conversation_id" is not null)
        or ("ai_usage"."kind" = 'routine' and "ai_usage"."routine_run_id" is not null)
        or ("ai_usage"."kind" = 'agent' and "ai_usage"."agent_session_id" is not null and "ai_usage"."agent_step_id" is not null)
        or ("ai_usage"."kind" = 'model' and "ai_usage"."installation_id" is not null and "ai_usage"."registration_id" is not null
          and "ai_usage"."release_digest" is not null and "ai_usage"."function_id" is not null and "ai_usage"."job_id" is not null)
        or ("ai_usage"."kind" = 'job' and "ai_usage"."job_id" is not null
          and num_nonnulls("ai_usage"."installation_id", "ai_usage"."registration_id", "ai_usage"."release_digest", "ai_usage"."function_id",
            "ai_usage"."routine_id", "ai_usage"."routine_run_id", "ai_usage"."agent_session_id", "ai_usage"."agent_turn_id", "ai_usage"."agent_step_id",
            "ai_usage"."user_id", "ai_usage"."customer_conversation_id", "ai_usage"."recording_id") = 0));