ALTER TABLE "customer_conversations" DROP CONSTRAINT "customer_conversations_status";--> statement-breakpoint
ALTER TABLE "customer_agent_lines" ADD COLUMN "created_by" jsonb;--> statement-breakpoint
ALTER TABLE "customer_agent_lines" ADD COLUMN "detached_by" jsonb;--> statement-breakpoint
ALTER TABLE "customer_messages" ADD COLUMN "dispatched_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "customer_messages" ADD COLUMN "claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "customer_numbers" ADD COLUMN "whatsapp_changed_by" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "customer_conversations_line_sender_uq" ON "customer_conversations" USING btree ("line_id","caller_number") WHERE "customer_conversations"."channel" = 'text' and "customer_conversations"."line_id" is not null and "customer_conversations"."status" in ('waiting','ringing','open');--> statement-breakpoint
CREATE INDEX "customer_conversations_live_lines_idx" ON "customer_conversations" USING btree ("workspace_id","created_at") WHERE "customer_conversations"."line_id" is not null and "customer_conversations"."status" in ('waiting','ringing','open');--> statement-breakpoint
CREATE INDEX "customer_conversations_sender_idx" ON "customer_conversations" USING btree ("workspace_id","line_id","caller_number","created_at");--> statement-breakpoint
CREATE INDEX "customer_conversations_created_idx" ON "customer_conversations" USING btree ("workspace_id","created_at","id");--> statement-breakpoint
CREATE INDEX "customer_conversations_agent_created_idx" ON "customer_conversations" USING btree ("workspace_id","agent_id","created_at","id");--> statement-breakpoint
CREATE INDEX "customer_messages_dispatched_idx" ON "customer_messages" USING btree ("workspace_id","dispatched_at") WHERE "customer_messages"."dispatched_at" is not null;--> statement-breakpoint
CREATE INDEX "customer_messages_due_idx" ON "customer_messages" USING btree ("due_at") WHERE "customer_messages"."status" in ('queued','processing','reply_ready','sending');--> statement-breakpoint
ALTER TABLE "customer_conversations" ADD CONSTRAINT "customer_conversations_status" CHECK ("customer_conversations"."status" in ('waiting','ringing','open','ended','logged','log_failed','missed'));