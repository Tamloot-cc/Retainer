CREATE TABLE "deletion_requests" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"record_ids" uuid[] NOT NULL,
	"reason" text NOT NULL,
	"fingerprint" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"requested_by" jsonb NOT NULL,
	"decided_by" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "deletion_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "deletion_requests" ADD CONSTRAINT "deletion_requests_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "deletion_requests_status_idx" ON "deletion_requests" USING btree ("workspace_id","status","created_at");--> statement-breakpoint
CREATE POLICY "deletion_requests_workspace" ON "deletion_requests" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("deletion_requests"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("deletion_requests"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);