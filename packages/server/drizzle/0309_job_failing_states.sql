ALTER TABLE "jobs" DROP CONSTRAINT "job_state";--> statement-breakpoint
ALTER TABLE "jobs" DROP CONSTRAINT "job_terminal";--> statement-breakpoint
DROP INDEX "jobs_live_focus_uq";--> statement-breakpoint
DROP INDEX "jobs_expiry_idx";--> statement-breakpoint
DROP INDEX "jobs_first_start_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_live_focus_uq" ON "jobs" USING btree ("workspace_id","plan_id","focus_record_id") WHERE "jobs"."key_mode"='record' and "jobs"."state" in ('running','waiting','needs_you');--> statement-breakpoint
CREATE INDEX "jobs_expiry_idx" ON "jobs" USING btree ("workspace_id","expires_at","id") WHERE "jobs"."state" in ('running','waiting','needs_you');--> statement-breakpoint
CREATE INDEX "jobs_first_start_idx" ON "jobs" USING btree ("start_at","workspace_id") WHERE "jobs"."start_at" is not null and "jobs"."runs_started"=0 and "jobs"."state" in ('running','waiting','needs_you');--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "job_failing" CHECK (("jobs"."failing_since" is not null)=("jobs"."ended_at" is null and "jobs"."state_reason" is not null));--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "job_state" CHECK ("jobs"."state" in ('running','waiting','needs_you','done','stopped','expired'));--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "job_terminal" CHECK (("jobs"."state" in ('running','waiting','needs_you'))=("jobs"."ended_at" is null));