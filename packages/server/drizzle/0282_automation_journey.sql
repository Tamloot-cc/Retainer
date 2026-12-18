ALTER TABLE "agent_sessions" ADD COLUMN "automation_plan_ids" uuid[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD COLUMN "automation_voice_ids" uuid[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "automation_requests" ADD COLUMN "note" text;--> statement-breakpoint
ALTER TABLE "automation_requests" ADD COLUMN "undo" jsonb;--> statement-breakpoint
ALTER TABLE "automation_requests" ADD COLUMN "unattended_window_id" uuid;--> statement-breakpoint
ALTER TABLE "automation_requests" ADD COLUMN "journey" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "automation_requests" ADD COLUMN "undone_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "automation_requests" ADD COLUMN "chat_id" uuid;--> statement-breakpoint
ALTER TABLE "job_plan_versions" ADD COLUMN "note" text;--> statement-breakpoint
ALTER TABLE "job_plans" ADD COLUMN "chat_id" uuid;--> statement-breakpoint
ALTER TABLE "voice_agent_versions" ADD COLUMN "note" text;--> statement-breakpoint
ALTER TABLE "voice_agents" ADD COLUMN "chat_id" uuid;