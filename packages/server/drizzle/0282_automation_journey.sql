ALTER TABLE "automation_requests" ADD COLUMN "note" text;--> statement-breakpoint
ALTER TABLE "automation_requests" ADD COLUMN "undo" jsonb;--> statement-breakpoint
ALTER TABLE "automation_requests" ADD COLUMN "undone_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "automation_requests" ADD COLUMN "chat_id" uuid;--> statement-breakpoint
ALTER TABLE "job_plan_versions" ADD COLUMN "note" text;--> statement-breakpoint
ALTER TABLE "job_plans" ADD COLUMN "chat_id" uuid;