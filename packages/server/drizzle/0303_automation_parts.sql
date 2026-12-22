ALTER TABLE "automation_requests" ALTER COLUMN "progress" SET DEFAULT '{}'::jsonb;--> statement-breakpoint
ALTER TABLE "automation_requests" ALTER COLUMN "progress" SET NOT NULL;