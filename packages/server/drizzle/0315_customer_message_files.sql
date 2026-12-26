ALTER TABLE "customer_messages" DROP CONSTRAINT "customer_messages_status";--> statement-breakpoint
ALTER TABLE "customer_messages" ADD COLUMN "media_id" text;--> statement-breakpoint
ALTER TABLE "customer_messages" ADD COLUMN "media_type" text;--> statement-breakpoint
ALTER TABLE "customer_messages" ADD COLUMN "no_answer" text;--> statement-breakpoint
ALTER TABLE "customer_messages" ADD CONSTRAINT "customer_messages_status" CHECK ("customer_messages"."status" in ('queued','processing','reply_ready','sending','sent','no_answer','failed','uncertain','expired'));