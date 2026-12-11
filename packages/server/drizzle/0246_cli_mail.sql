CREATE TABLE "cli_mail" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"recipient" text NOT NULL,
	"subject" text NOT NULL,
	"body" text NOT NULL,
	"link" text NOT NULL,
	"account_link" text,
	"due_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "cli_mail" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "cli_mail_due_idx" ON "cli_mail" USING btree ("due_at") WHERE "cli_mail"."sent_at" is null;--> statement-breakpoint
CREATE POLICY "control_access" ON "cli_mail" AS PERMISSIVE FOR ALL TO "retainer_control" USING (true) WITH CHECK (true);