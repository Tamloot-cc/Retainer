ALTER TABLE "customer_conversations" ADD COLUMN "provider_call_sid" text;--> statement-breakpoint
ALTER TABLE "customer_numbers" ADD COLUMN "assigned_by" jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "customer_numbers" ADD COLUMN "unassigned_by" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "customer_conversations_call_sid_uq" ON "customer_conversations" USING btree ("provider_call_sid") WHERE "customer_conversations"."provider_call_sid" is not null;--> statement-breakpoint
CREATE INDEX "customer_conversations_inbound_calls_idx" ON "customer_conversations" USING btree ("created_at") WHERE "customer_conversations"."provider_call_sid" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "customer_numbers_provider_assigned_uq" ON "customer_numbers" USING btree ("provider","provider_id") WHERE "customer_numbers"."unassigned_at" is null;