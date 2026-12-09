CREATE TABLE "job_bulk_reviews" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"plan_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"requester_id" uuid NOT NULL,
	"input" jsonb NOT NULL,
	"receipt" jsonb,
	"expires_at" timestamp with time zone DEFAULT clock_timestamp()+interval '30 minutes' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "job_bulk_reviews" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "job_bulk_reviews" ADD CONSTRAINT "job_bulk_reviews_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_bulk_reviews" ADD CONSTRAINT "job_bulk_reviews_version_fk" FOREIGN KEY ("workspace_id","plan_id","version_id") REFERENCES "public"."job_plan_versions"("workspace_id","plan_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "job_bulk_reviews_requester_idx" ON "job_bulk_reviews" USING btree ("workspace_id","plan_id","requester_id","expires_at") WHERE "job_bulk_reviews"."receipt" is null;--> statement-breakpoint
CREATE POLICY "job_bulk_reviews_workspace" ON "job_bulk_reviews" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("job_bulk_reviews"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("job_bulk_reviews"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);