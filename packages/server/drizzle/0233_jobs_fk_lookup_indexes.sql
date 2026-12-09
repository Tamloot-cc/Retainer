CREATE INDEX "job_actions_first_run_idx" ON "job_actions" USING btree ("first_run_id");--> statement-breakpoint
CREATE INDEX "job_receipts_result_job_idx" ON "job_delivery_receipts" USING btree ("result_job_id") WHERE "job_delivery_receipts"."result_job_id" is not null;--> statement-breakpoint
CREATE INDEX "job_receipts_result_action_idx" ON "job_delivery_receipts" USING btree ("result_action_id") WHERE "job_delivery_receipts"."result_action_id" is not null;--> statement-breakpoint
CREATE INDEX "job_inbox_job_idx" ON "job_inbox" USING btree ("job_id");--> statement-breakpoint
CREATE INDEX "job_inbox_receipt_idx" ON "job_inbox" USING btree ("receipt_id");--> statement-breakpoint
CREATE INDEX "job_inbox_run_idx" ON "job_inbox" USING btree ("run_id","seq") WHERE "job_inbox"."run_id" is not null;--> statement-breakpoint
CREATE INDEX "job_plans_active_version_idx" ON "job_plans" USING btree ("active_version_id") WHERE "job_plans"."active_version_id" is not null;--> statement-breakpoint
CREATE INDEX "job_questions_job_idx" ON "job_questions" USING btree ("workspace_id","job_id");--> statement-breakpoint
CREATE INDEX "job_questions_record_idx" ON "job_questions" USING btree ("record_id") WHERE "job_questions"."record_id" is not null;--> statement-breakpoint
CREATE INDEX "job_threads_first_action_idx" ON "job_threads" USING btree ("first_action_id");--> statement-breakpoint
CREATE INDEX "job_occurrences_trigger_idx" ON "job_trigger_occurrences" USING btree ("workspace_id","plan_id","trigger_id");--> statement-breakpoint
CREATE INDEX "job_occurrences_version_idx" ON "job_trigger_occurrences" USING btree ("version_id");--> statement-breakpoint
CREATE INDEX "jobs_plan_idx" ON "jobs" USING btree ("plan_id");--> statement-breakpoint
CREATE INDEX "jobs_version_idx" ON "jobs" USING btree ("version_id");--> statement-breakpoint
CREATE INDEX "jobs_final_run_idx" ON "jobs" USING btree ("final_run_id") WHERE "jobs"."final_run_id" is not null;