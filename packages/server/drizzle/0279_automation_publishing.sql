ALTER TABLE "job_plan_versions" ADD COLUMN "consent_scope" jsonb;--> statement-breakpoint
ALTER TABLE "job_plan_versions" ADD COLUMN "consent_source_id" uuid;--> statement-breakpoint
ALTER TABLE "job_plan_versions" ADD COLUMN "consent_requested_by" jsonb;--> statement-breakpoint
ALTER TABLE "job_plan_versions" ADD COLUMN "consent_declined_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "voice_agent_proposals" ADD COLUMN "access_requested_by" jsonb;--> statement-breakpoint
ALTER TABLE "voice_agent_proposals" ADD COLUMN "account_decisions" jsonb DEFAULT '{}'::jsonb NOT NULL;