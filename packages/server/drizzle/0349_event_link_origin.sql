ALTER TABLE "event_links" ADD COLUMN "added_as" text;--> statement-breakpoint
ALTER TABLE "event_links" ADD COLUMN "record_named" boolean DEFAULT false NOT NULL;