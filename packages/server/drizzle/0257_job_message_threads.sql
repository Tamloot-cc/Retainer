ALTER TABLE "job_threads" RENAME COLUMN "connection_id" TO "account_id";--> statement-breakpoint
ALTER TABLE "job_threads" DROP CONSTRAINT "job_threads_workspace_id_provider_connection_id_provider_thread_id_pk";--> statement-breakpoint
ALTER TABLE "job_threads" ADD CONSTRAINT "job_threads_workspace_id_provider_account_id_provider_thread_id_pk" PRIMARY KEY("workspace_id","provider","account_id","provider_thread_id");--> statement-breakpoint
ALTER TABLE "source_items" ADD COLUMN "thread_id" text GENERATED ALWAYS AS (case when strpos(external_id, ':') > 1 then split_part(external_id, ':', 1) end) STORED;--> statement-breakpoint
ALTER TABLE "source_revisions" ADD COLUMN "settled_for_jobs" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "job_actions_provider_message_idx" ON "job_actions" USING btree ("workspace_id","provider_message_id") WHERE "job_actions"."provider_message_id" is not null;--> statement-breakpoint
CREATE INDEX "source_items_thread_idx" ON "source_items" USING btree ("workspace_id","account_id","thread_id") WHERE "source_items"."thread_id" is not null;