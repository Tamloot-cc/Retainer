ALTER TABLE "job_plans" DROP CONSTRAINT "job_plans_status";--> statement-breakpoint
ALTER TABLE "job_plans" ADD CONSTRAINT "job_plans_status" CHECK ("job_plans"."status" in ('draft','active','paused','archived')
        and ("job_plans"."status" not in ('active','paused') or "job_plans"."active_version_id" is not null)
        and ("job_plans"."status"<>'paused' or "job_plans"."kind"='shared'));