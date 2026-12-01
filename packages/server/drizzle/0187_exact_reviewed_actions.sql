ALTER TABLE "routine_enrollments" ADD COLUMN "reviewed_start_version_id" uuid;--> statement-breakpoint
ALTER TABLE "routine_runs" ADD COLUMN "exact_record" boolean DEFAULT false NOT NULL;