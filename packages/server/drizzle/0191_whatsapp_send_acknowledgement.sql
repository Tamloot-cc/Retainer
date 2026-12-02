ALTER TABLE "whatsapp_attempts" ADD COLUMN "acknowledged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "whatsapp_attempts" ADD COLUMN "acknowledged_by" jsonb;