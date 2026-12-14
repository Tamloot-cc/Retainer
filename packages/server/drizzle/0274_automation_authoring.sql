CREATE TABLE "automation_request_steps" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"operation" text NOT NULL,
	"key" text NOT NULL,
	"payload_digest" text NOT NULL,
	"revision" uuid NOT NULL,
	"actor" jsonb NOT NULL,
	"result" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "automation_request_steps_workspace_id_owner_id_operation_key_unique" UNIQUE("workspace_id","owner_id","operation","key")
);
--> statement-breakpoint
ALTER TABLE "automation_request_steps" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "automation_requests" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"origin" jsonb NOT NULL,
	"title" text NOT NULL,
	"intent" text NOT NULL,
	"revision" uuid NOT NULL,
	"target" jsonb,
	"expected_revision" text,
	"job_setup" jsonb,
	"voice_draft_id" uuid,
	"voice_receipt" jsonb,
	"job_draft_id" uuid,
	"bulk_review_id" uuid,
	"cancelled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "automation_requests_workspace_id_id_owner_id_unique" UNIQUE("workspace_id","id","owner_id")
);
--> statement-breakpoint
ALTER TABLE "automation_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "job_drafts" ADD COLUMN "routing_review" jsonb;--> statement-breakpoint
ALTER TABLE "job_drafts" ADD COLUMN "cancelled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "job_previews" ADD COLUMN "call_sample" jsonb;--> statement-breakpoint
ALTER TABLE "voice_agent_proposals" ADD COLUMN "withdrawn_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "voice_agent_proposals" ADD COLUMN "expected_impact" text;--> statement-breakpoint
ALTER TABLE "automation_request_steps" ADD CONSTRAINT "automation_request_steps_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_request_steps" ADD CONSTRAINT "automation_request_steps_request_fk" FOREIGN KEY ("workspace_id","request_id","owner_id") REFERENCES "public"."automation_requests"("workspace_id","id","owner_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_requests" ADD CONSTRAINT "automation_requests_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "automation_request_steps_revision_idx" ON "automation_request_steps" USING btree ("workspace_id","request_id","owner_id","revision","created_at");--> statement-breakpoint
CREATE INDEX "automation_requests_owner_idx" ON "automation_requests" USING btree ("workspace_id","owner_id","updated_at","id");--> statement-breakpoint
CREATE POLICY "automation_request_steps_workspace" ON "automation_request_steps" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("automation_request_steps"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("automation_request_steps"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "automation_requests_workspace" ON "automation_requests" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("automation_requests"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("automation_requests"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);