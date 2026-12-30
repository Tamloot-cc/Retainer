DROP INDEX "job_watches_pending_idx";--> statement-breakpoint
CREATE INDEX "job_watches_record_idx" ON "job_watches" USING btree ("workspace_id","record_id");