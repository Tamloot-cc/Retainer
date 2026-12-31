ALTER TABLE "job_actions" ADD COLUMN "held" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "test" jsonb;--> statement-breakpoint
CREATE INDEX "job_actions_unsettled_idx" ON "job_actions" USING btree ("workspace_id","job_id") WHERE "job_actions"."status"='unknown' or ("job_actions"."status"='pending' and "job_actions"."dispatch_state"='submitted');--> statement-breakpoint
ALTER TABLE "job_actions" ADD CONSTRAINT "job_action_held" CHECK (not "job_actions"."held" or ("job_actions"."dispatch_state"='reserved' and "job_actions"."status"='done' and
        num_nonnulls("job_actions"."extension_job_id","job_actions"."provider_message_id","job_actions"."provider_thread_id")=0));