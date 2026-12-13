ALTER TABLE "customer_agent_lines" RENAME TO "voice_agent_lines";--> statement-breakpoint
ALTER TABLE "customer_agent_proposals" RENAME TO "voice_agent_proposals";--> statement-breakpoint
ALTER TABLE "customer_agent_versions" RENAME TO "voice_agent_versions";--> statement-breakpoint
ALTER TABLE "customer_agents" RENAME TO "voice_agents";--> statement-breakpoint
ALTER TABLE "voice_agent_lines" DROP CONSTRAINT "customer_agent_lines_ws_id_uq";--> statement-breakpoint
ALTER TABLE "voice_agent_lines" DROP CONSTRAINT "customer_agent_lines_slug_uq";--> statement-breakpoint
ALTER TABLE "voice_agent_versions" DROP CONSTRAINT "customer_agent_versions_ws_agent_id_uq";--> statement-breakpoint
ALTER TABLE "voice_agents" DROP CONSTRAINT "customer_agents_ws_id_uq";--> statement-breakpoint
ALTER TABLE "ai_usage" DROP CONSTRAINT "ai_usage_kind";--> statement-breakpoint
ALTER TABLE "ai_usage" DROP CONSTRAINT "ai_usage_caller";--> statement-breakpoint
ALTER TABLE "voice_agent_lines" DROP CONSTRAINT "customer_agent_lines_address";--> statement-breakpoint
ALTER TABLE "voice_agent_lines" DROP CONSTRAINT "customer_agent_lines_workspace_id_workspaces_id_fk";
--> statement-breakpoint
ALTER TABLE "voice_agent_lines" DROP CONSTRAINT "customer_agent_lines_number_fk";
--> statement-breakpoint
ALTER TABLE "voice_agent_proposals" DROP CONSTRAINT "customer_agent_proposals_workspace_id_workspaces_id_fk";
--> statement-breakpoint
ALTER TABLE "voice_agent_versions" DROP CONSTRAINT "customer_agent_versions_workspace_id_workspaces_id_fk";
--> statement-breakpoint
ALTER TABLE "voice_agents" DROP CONSTRAINT "customer_agents_workspace_id_workspaces_id_fk";
--> statement-breakpoint
DROP INDEX "customer_agent_lines_number_uq";--> statement-breakpoint
DROP INDEX "customer_agent_lines_agent_idx";--> statement-breakpoint
DROP INDEX "customer_agent_lines_number_idx";--> statement-breakpoint
DROP INDEX "customer_agent_proposals_agent_idx";--> statement-breakpoint
DROP INDEX "customer_agents_version_idx";--> statement-breakpoint
ALTER TABLE "voice_agent_lines" ADD CONSTRAINT "voice_agent_lines_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voice_agent_lines" ADD CONSTRAINT "voice_agent_lines_number_fk" FOREIGN KEY ("workspace_id","number_id") REFERENCES "public"."customer_numbers"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voice_agent_proposals" ADD CONSTRAINT "voice_agent_proposals_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voice_agent_versions" ADD CONSTRAINT "voice_agent_versions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "voice_agents" ADD CONSTRAINT "voice_agents_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "voice_agent_lines_number_uq" ON "voice_agent_lines" USING btree ("number_id") WHERE "voice_agent_lines"."detached_at" is null;--> statement-breakpoint
CREATE INDEX "voice_agent_lines_agent_idx" ON "voice_agent_lines" USING btree ("workspace_id","agent_id");--> statement-breakpoint
CREATE INDEX "voice_agent_lines_number_idx" ON "voice_agent_lines" USING btree ("workspace_id","number_id");--> statement-breakpoint
CREATE INDEX "voice_agent_proposals_agent_idx" ON "voice_agent_proposals" USING btree ("workspace_id","agent_id","created_at");--> statement-breakpoint
CREATE INDEX "voice_agents_version_idx" ON "voice_agents" USING btree ("workspace_id","id","active_version_id");--> statement-breakpoint
ALTER TABLE "voice_agent_lines" ADD CONSTRAINT "voice_agent_lines_ws_id_uq" UNIQUE("workspace_id","id");--> statement-breakpoint
ALTER TABLE "voice_agent_lines" ADD CONSTRAINT "voice_agent_lines_slug_uq" UNIQUE("slug");--> statement-breakpoint
ALTER TABLE "voice_agent_versions" ADD CONSTRAINT "voice_agent_versions_ws_agent_id_uq" UNIQUE("workspace_id","agent_id","id");--> statement-breakpoint
ALTER TABLE "voice_agents" ADD CONSTRAINT "voice_agents_ws_id_uq" UNIQUE("workspace_id","id");--> statement-breakpoint
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_kind" CHECK ("ai_usage"."kind" in ('model', 'agent', 'routine', 'customer_agent', 'voice_agent', 'notes', 'job'));--> statement-breakpoint
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_caller" CHECK (("ai_usage"."kind" = 'notes')
        or ("ai_usage"."kind" in ('customer_agent', 'voice_agent') and "ai_usage"."customer_conversation_id" is not null)
        or ("ai_usage"."kind" = 'routine' and "ai_usage"."routine_run_id" is not null)
        or ("ai_usage"."kind" = 'agent' and "ai_usage"."agent_session_id" is not null and "ai_usage"."agent_step_id" is not null)
        or ("ai_usage"."kind" = 'model' and "ai_usage"."installation_id" is not null and "ai_usage"."registration_id" is not null
          and "ai_usage"."release_digest" is not null and "ai_usage"."function_id" is not null and "ai_usage"."job_id" is not null)
        or ("ai_usage"."kind" = 'job' and "ai_usage"."job_id" is not null
          and num_nonnulls("ai_usage"."installation_id", "ai_usage"."registration_id", "ai_usage"."release_digest", "ai_usage"."function_id",
            "ai_usage"."routine_id", "ai_usage"."routine_run_id", "ai_usage"."agent_session_id", "ai_usage"."agent_turn_id", "ai_usage"."agent_step_id",
            "ai_usage"."user_id", "ai_usage"."customer_conversation_id", "ai_usage"."recording_id") = 0));--> statement-breakpoint
ALTER TABLE "voice_agent_lines" ADD CONSTRAINT "voice_agent_lines_address" CHECK (num_nonnulls("voice_agent_lines"."number_id", "voice_agent_lines"."slug") = 1);--> statement-breakpoint
ALTER POLICY "customer_agent_lines_workspace" ON "voice_agent_lines" RENAME TO "voice_agent_lines_workspace";--> statement-breakpoint
ALTER POLICY "customer_agent_proposals_workspace" ON "voice_agent_proposals" RENAME TO "voice_agent_proposals_workspace";--> statement-breakpoint
ALTER POLICY "customer_agent_versions_workspace" ON "voice_agent_versions" RENAME TO "voice_agent_versions_workspace";--> statement-breakpoint
ALTER POLICY "customer_agents_workspace" ON "voice_agents" RENAME TO "voice_agents_workspace";