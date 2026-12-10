CREATE TABLE "linkedin_deltas" (
	"workspace_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"rows" jsonb NOT NULL,
	CONSTRAINT "linkedin_deltas_workspace_id_event_id_pk" PRIMARY KEY("workspace_id","event_id"),
	CONSTRAINT "linkedin_deltas_position_uq" UNIQUE("workspace_id","thread_id","position")
);
--> statement-breakpoint
ALTER TABLE "linkedin_deltas" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "linkedin_receipts" (
	"workspace_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"capture_id" uuid NOT NULL,
	"request_hash" text NOT NULL,
	"response" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "linkedin_receipts_workspace_id_thread_id_capture_id_pk" PRIMARY KEY("workspace_id","thread_id","capture_id")
);
--> statement-breakpoint
ALTER TABLE "linkedin_receipts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "linkedin_threads" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"provider_thread_id" text NOT NULL,
	"contact_id" uuid NOT NULL,
	"head" uuid,
	"retracted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "linkedin_threads_identity_uq" UNIQUE("workspace_id","user_id","provider_thread_id"),
	CONSTRAINT "linkedin_threads_ws_id_uq" UNIQUE("workspace_id","id")
);
--> statement-breakpoint
ALTER TABLE "linkedin_threads" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "oauth_grant_references" ADD COLUMN "recorder_linkedin" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "linkedin_deltas" ADD CONSTRAINT "linkedin_deltas_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linkedin_deltas" ADD CONSTRAINT "linkedin_deltas_thread_fk" FOREIGN KEY ("workspace_id","thread_id") REFERENCES "public"."linkedin_threads"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linkedin_receipts" ADD CONSTRAINT "linkedin_receipts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linkedin_receipts" ADD CONSTRAINT "linkedin_receipts_thread_fk" FOREIGN KEY ("workspace_id","thread_id") REFERENCES "public"."linkedin_threads"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "linkedin_threads" ADD CONSTRAINT "linkedin_threads_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "linkedin_deltas_workspace" ON "linkedin_deltas" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("linkedin_deltas"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("linkedin_deltas"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "linkedin_receipts_workspace" ON "linkedin_receipts" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("linkedin_receipts"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("linkedin_receipts"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "linkedin_threads_workspace" ON "linkedin_threads" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("linkedin_threads"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("linkedin_threads"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);