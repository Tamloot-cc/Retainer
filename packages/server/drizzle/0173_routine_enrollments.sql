CREATE TABLE "agent_requests" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"enrollment_id" uuid,
	"record_id" uuid NOT NULL,
	"recipient" jsonb NOT NULL,
	"question" text NOT NULL,
	"options" jsonb,
	"answer" jsonb,
	"answered_by" jsonb,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "routine_enrollment_log" (
	"workspace_id" uuid NOT NULL,
	"enrollment_id" uuid NOT NULL,
	"run_id" uuid PRIMARY KEY NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"note" text,
	"ended" text NOT NULL,
	"wake_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "routine_enrollment_log" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "routine_enrollments" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"routine_id" uuid NOT NULL,
	"record_id" uuid NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"input" jsonb NOT NULL,
	"state" jsonb,
	"limits" jsonb NOT NULL,
	"tool_counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"wake_at" timestamp with time zone,
	"wake" jsonb,
	"feed_position" bigint NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"run_count" integer DEFAULT 0 NOT NULL,
	"misses" integer DEFAULT 0 NOT NULL,
	"started_by" jsonb NOT NULL,
	"starter_user_id" text,
	"outcome" text,
	"code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "routine_enrollments_ws_id_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "routine_enrollments_status" CHECK ("routine_enrollments"."status" in ('active','asking','stuck','finished','stopped','expired')),
	CONSTRAINT "routine_enrollments_wake_pair" CHECK (("routine_enrollments"."wake" is null) = ("routine_enrollments"."wake_at" is null))
);
--> statement-breakpoint
ALTER TABLE "routine_enrollments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "routine_runs" DROP CONSTRAINT "routine_runs_trigger_kind";--> statement-breakpoint
ALTER TABLE "routine_runs" ADD COLUMN "enrollment_id" uuid;--> statement-breakpoint
ALTER TABLE "routine_runs" ADD COLUMN "enrollment_wake" jsonb;--> statement-breakpoint
ALTER TABLE "routine_runs" ADD COLUMN "enrollment_wake_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "routine_runs" ADD COLUMN "enrollment_note" text;--> statement-breakpoint
ALTER TABLE "routine_runs" ADD COLUMN "enrollment_ended" text;--> statement-breakpoint
ALTER TABLE "routine_runs" ADD COLUMN "enrollment_settled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "routine_runs" ADD COLUMN "enrollment_start" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_requests" ADD CONSTRAINT "agent_requests_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_requests" ADD CONSTRAINT "agent_requests_enrollment_fk" FOREIGN KEY ("workspace_id","enrollment_id") REFERENCES "public"."routine_enrollments"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routine_enrollment_log" ADD CONSTRAINT "routine_enrollment_log_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routine_enrollment_log" ADD CONSTRAINT "routine_enrollment_log_enrollment_fk" FOREIGN KEY ("workspace_id","enrollment_id") REFERENCES "public"."routine_enrollments"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routine_enrollments" ADD CONSTRAINT "routine_enrollments_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "routine_enrollments" ADD CONSTRAINT "routine_enrollments_routine_fk" FOREIGN KEY ("workspace_id","routine_id") REFERENCES "public"."routines"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_requests_one_open_uq" ON "agent_requests" USING btree ("enrollment_id") WHERE "agent_requests"."closed_at" is null;--> statement-breakpoint
CREATE INDEX "agent_requests_open_idx" ON "agent_requests" USING btree ("workspace_id","created_at") WHERE "agent_requests"."closed_at" is null;--> statement-breakpoint
CREATE INDEX "routine_enrollment_log_enrollment_idx" ON "routine_enrollment_log" USING btree ("enrollment_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "routine_enrollments_live_uq" ON "routine_enrollments" USING btree ("routine_id","record_id") WHERE "routine_enrollments"."status" in ('active','asking','stuck');--> statement-breakpoint
CREATE INDEX "routine_enrollments_routine_idx" ON "routine_enrollments" USING btree ("workspace_id","routine_id");--> statement-breakpoint
CREATE INDEX "routine_enrollments_record_idx" ON "routine_enrollments" USING btree ("workspace_id","record_id");--> statement-breakpoint
CREATE INDEX "routine_enrollments_wake_idx" ON "routine_enrollments" USING btree ("wake_at") WHERE "routine_enrollments"."status" in ('active','asking') and "routine_enrollments"."wake_at" is not null;--> statement-breakpoint
CREATE INDEX "routine_enrollments_expiry_idx" ON "routine_enrollments" USING btree ("expires_at") WHERE "routine_enrollments"."status" in ('active','asking','stuck');--> statement-breakpoint
ALTER TABLE "routine_runs" ADD CONSTRAINT "routine_runs_enrollment_fk" FOREIGN KEY ("workspace_id","enrollment_id") REFERENCES "public"."routine_enrollments"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "routine_runs_enrollment_unfinished_uq" ON "routine_runs" USING btree ("enrollment_id") WHERE "routine_runs"."enrollment_id" is not null and "routine_runs"."status" in ('queued','running','waiting');--> statement-breakpoint
CREATE INDEX "routine_runs_enrollment_idx" ON "routine_runs" USING btree ("workspace_id","enrollment_id");--> statement-breakpoint
ALTER TABLE "routine_runs" ADD CONSTRAINT "routine_runs_trigger_kind" CHECK ("routine_runs"."trigger_kind" in ('record', 'schedule', 'manual', 'test', 'preview', 'check', 'enrollment'));--> statement-breakpoint
CREATE POLICY "agent_requests_workspace" ON "agent_requests" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("agent_requests"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("agent_requests"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "routine_enrollment_log_workspace" ON "routine_enrollment_log" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("routine_enrollment_log"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("routine_enrollment_log"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "routine_enrollments_workspace" ON "routine_enrollments" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("routine_enrollments"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("routine_enrollments"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);