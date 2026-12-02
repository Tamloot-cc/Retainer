CREATE TABLE "whatsapp_signup_cleanups" (
	"attempt_id" uuid PRIMARY KEY NOT NULL,
	"customer" text,
	"setup_link" text,
	"phone_id" text,
	"number_hash" text
);
--> statement-breakpoint
ALTER TABLE "whatsapp_signup_cleanups" ENABLE ROW LEVEL SECURITY;