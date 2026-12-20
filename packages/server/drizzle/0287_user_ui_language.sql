ALTER TABLE "users" ADD COLUMN "ui_language" text;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_ui_language" CHECK ("users"."ui_language" in ('en', 'he'));