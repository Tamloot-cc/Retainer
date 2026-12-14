ALTER TABLE "job_drafts" ADD COLUMN "start_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "job_drafts" ADD COLUMN "start_zone" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "start_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "start_zone" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "missed_start_acknowledged_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "jobs_first_start_idx" ON "jobs" USING btree ("start_at","workspace_id") WHERE "jobs"."start_at" is not null and "jobs"."runs_started"=0 and "jobs"."state" in ('running','waiting','needs_you','stuck');--> statement-breakpoint
ALTER TABLE "job_drafts" ADD CONSTRAINT "job_drafts_start_time" CHECK (("job_drafts"."start_at" is null)=("job_drafts"."start_zone" is null) and
        ("job_drafts"."start_at" is null or "job_drafts"."start_request_id" is not null));--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_start_time" CHECK (("jobs"."start_at" is null)=("jobs"."start_zone" is null) and
        ("jobs"."start_at" is null or "jobs"."plan_kind"='one_off'));