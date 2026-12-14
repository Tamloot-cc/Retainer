ALTER TABLE "automation_requests" ADD COLUMN "control" jsonb;--> statement-breakpoint
ALTER TABLE "automation_requests" ADD COLUMN "control_plan_id" uuid;--> statement-breakpoint
ALTER TABLE "job_plans" ADD COLUMN "stop_on_retirement" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "job_plans" ADD CONSTRAINT "job_plans_retirement_stop" CHECK (not "job_plans"."stop_on_retirement" or "job_plans"."status"='archived');