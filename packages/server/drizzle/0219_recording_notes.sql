CREATE TABLE "recording_notes_days" (
	"workspace_id" uuid NOT NULL,
	"day" date NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "recording_notes_days_workspace_id_day_pk" PRIMARY KEY("workspace_id","day"),
	CONSTRAINT "recording_notes_days_count" CHECK ("recording_notes_days"."count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "recording_notes_days" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "ai_usage" DROP CONSTRAINT "ai_usage_kind";--> statement-breakpoint
ALTER TABLE "ai_usage" DROP CONSTRAINT "ai_usage_caller";--> statement-breakpoint
ALTER TABLE "model_calls" DROP CONSTRAINT "model_calls_owner_kind";--> statement-breakpoint
DROP INDEX "recordings_due_idx";--> statement-breakpoint
ALTER TABLE "ai_usage" ADD COLUMN "recording_id" uuid;--> statement-breakpoint
ALTER TABLE "recording_settings" ADD COLUMN "notes_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "recording_settings" ADD COLUMN "notes_fields" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "recording_settings" ADD COLUMN "person_type_id" uuid;--> statement-breakpoint
ALTER TABLE "recording_settings" ADD COLUMN "person_fields" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "recording_settings" ADD COLUMN "notes_instructions" text;--> statement-breakpoint
ALTER TABLE "recordings" ADD COLUMN "recorded_by" uuid;--> statement-breakpoint
ALTER TABLE "recordings" ADD COLUMN "notes_status" text DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE "recordings" ADD COLUMN "notes_error" text;--> statement-breakpoint
ALTER TABLE "recordings" ADD COLUMN "notes_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "recordings" ADD COLUMN "notes_answer" jsonb;--> statement-breakpoint
ALTER TABLE "recordings" ADD COLUMN "notes_run" jsonb;--> statement-breakpoint
ALTER TABLE "recordings" ADD COLUMN "notes_started_fence" bigint;--> statement-breakpoint
ALTER TABLE "recordings" ADD COLUMN "fallback_title_assertion_id" uuid;--> statement-breakpoint
ALTER TABLE "recordings" ADD COLUMN "notes_field_id" uuid;--> statement-breakpoint
ALTER TABLE "recordings" ADD COLUMN "title_fallback" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "recording_notes_days" ADD CONSTRAINT "recording_notes_days_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "recordings_due_idx" ON "recordings" USING btree ("due_at") WHERE "recordings"."status" in ('open','sealed','joined') or ("recordings"."status"='done' and ("recordings"."transcript"='pending' or "recordings"."notes_status"='pending'));--> statement-breakpoint
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_kind" CHECK ("ai_usage"."kind" in ('model', 'agent', 'routine', 'customer_agent', 'notes'));--> statement-breakpoint
ALTER TABLE "ai_usage" ADD CONSTRAINT "ai_usage_caller" CHECK (("ai_usage"."kind" = 'notes') or ("ai_usage"."kind" = 'customer_agent' and "ai_usage"."customer_conversation_id" is not null) or ("ai_usage"."kind" = 'routine' and "ai_usage"."routine_run_id" is not null) or ("ai_usage"."kind" = 'agent' and "ai_usage"."agent_session_id" is not null and "ai_usage"."agent_step_id" is not null) or ("ai_usage"."kind" = 'model' and "ai_usage"."installation_id" is not null and "ai_usage"."registration_id" is not null and "ai_usage"."release_digest" is not null and "ai_usage"."function_id" is not null and "ai_usage"."job_id" is not null));--> statement-breakpoint
ALTER TABLE "model_calls" ADD CONSTRAINT "model_calls_owner_kind" CHECK ("model_calls"."owner_kind" in ('routine', 'extension', 'notes'));--> statement-breakpoint
ALTER TABLE "recording_settings" ADD CONSTRAINT "recording_settings_notes_instructions" CHECK (char_length("recording_settings"."notes_instructions")<=2000);--> statement-breakpoint
ALTER TABLE "recordings" ADD CONSTRAINT "recordings_notes" CHECK ("recordings"."notes_status"='off' or ("recordings"."status"='done' and "recordings"."notes_status" in ('pending','ready','failed')));--> statement-breakpoint
ALTER TABLE "recordings" ADD CONSTRAINT "recordings_notes_error" CHECK (("recordings"."notes_status"='failed') = ("recordings"."notes_error" is not null) and ("recordings"."notes_error" is null or "recordings"."notes_error" in ('model','empty','too_long','refused','write')));--> statement-breakpoint
ALTER TABLE "recordings" ADD CONSTRAINT "recordings_notes_attempts" CHECK ("recordings"."notes_attempts">=0);--> statement-breakpoint
CREATE POLICY "recording_notes_days_workspace" ON "recording_notes_days" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("recording_notes_days"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("recording_notes_days"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);