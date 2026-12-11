CREATE TABLE "cli_notices" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"window_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"detail" text NOT NULL,
	"undo" text NOT NULL,
	"workspace_path" text,
	"urgent" boolean NOT NULL,
	"queued" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cli_notices" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "cli_windows" (
	"approval_id" uuid PRIMARY KEY NOT NULL,
	"recipient" text NOT NULL,
	"origin" text NOT NULL,
	"next_digest_at" timestamp with time zone DEFAULT now()+interval '15 minutes' NOT NULL,
	"summarized" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cli_windows" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "cli_notices" ADD CONSTRAINT "cli_notices_window_id_cli_windows_approval_id_fk" FOREIGN KEY ("window_id") REFERENCES "public"."cli_windows"("approval_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cli_windows" ADD CONSTRAINT "cli_windows_approval_id_cli_approvals_id_fk" FOREIGN KEY ("approval_id") REFERENCES "public"."cli_approvals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cli_notices_window_idx" ON "cli_notices" USING btree ("window_id","created_at");--> statement-breakpoint
CREATE INDEX "cli_windows_due_idx" ON "cli_windows" USING btree ("next_digest_at") WHERE not "cli_windows"."summarized";--> statement-breakpoint
CREATE POLICY "control_access" ON "cli_notices" AS PERMISSIVE FOR ALL TO "retainer_control" USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "control_access" ON "cli_windows" AS PERMISSIVE FOR ALL TO "retainer_control" USING (true) WITH CHECK (true);