ALTER TABLE "job_actions" DROP CONSTRAINT "job_action_kind";--> statement-breakpoint
DROP INDEX "customer_conversations_inbound_calls_idx";--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD COLUMN "called_record_id" uuid;--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD COLUMN "from_number_id" uuid;--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD COLUMN "goal" text;--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD COLUMN "job_id" uuid;--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD COLUMN "job_action_id" uuid;--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD COLUMN "hangup_reason" text;--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD COLUMN "settled_for_jobs" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD CONSTRAINT "customer_conversations_number_fk" FOREIGN KEY ("workspace_id","from_number_id") REFERENCES "public"."customer_numbers"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "customer_conversations_job_action_uq" ON "customer_conversations" USING btree ("job_action_id") WHERE "customer_conversations"."job_action_id" is not null;--> statement-breakpoint
CREATE INDEX "customer_conversations_number_idx" ON "customer_conversations" USING btree ("from_number_id") WHERE "customer_conversations"."from_number_id" is not null;--> statement-breakpoint
CREATE INDEX "customer_conversations_job_idx" ON "customer_conversations" USING btree ("job_id") WHERE "customer_conversations"."job_id" is not null;--> statement-breakpoint
CREATE INDEX "customer_conversations_outbound_idx" ON "customer_conversations" USING btree ("workspace_id","caller_number","created_at") WHERE "customer_conversations"."direction" = 'outbound';--> statement-breakpoint
CREATE INDEX "customer_conversations_phone_budget_idx" ON "customer_conversations" USING btree ("created_at") WHERE "customer_conversations"."provider_call_sid" is not null or "customer_conversations"."direction" = 'outbound';--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD CONSTRAINT "customer_conversations_outbound" CHECK (("customer_conversations"."direction" = 'outbound') = ("customer_conversations"."job_action_id" is not null) and ("customer_conversations"."direction" = 'inbound' or num_nonnulls("customer_conversations"."called_record_id", "customer_conversations"."from_number_id", "customer_conversations"."goal", "customer_conversations"."job_id", "customer_conversations"."caller_number") = 5));--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD CONSTRAINT "customer_conversations_hangup" CHECK ("customer_conversations"."hangup_reason" in ('machine','stopped'));--> statement-breakpoint
ALTER TABLE "job_actions" ADD CONSTRAINT "job_action_kind" CHECK ("job_actions"."kind" in ('record_write','model','tool','agent_call','call'));