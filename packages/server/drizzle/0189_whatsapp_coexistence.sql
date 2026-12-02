CREATE TABLE "whatsapp_attempts" (
	"workspace_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"generation" uuid NOT NULL,
	"thread" uuid NOT NULL,
	"conversation" uuid NOT NULL,
	"actor" jsonb NOT NULL,
	"body" text NOT NULL,
	"state" text NOT NULL,
	"dispatched" timestamp with time zone,
	"message_id" text,
	"acknowledged_at" timestamp with time zone,
	"acknowledged_by" jsonb,
	"next_check" timestamp with time zone,
	"error_code" integer,
	CONSTRAINT "whatsapp_attempts_workspace_id_request_id_pk" PRIMARY KEY("workspace_id","request_id"),
	CONSTRAINT "whatsapp_attempt_message" UNIQUE("generation","message_id")
);
--> statement-breakpoint
ALTER TABLE "whatsapp_attempts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "whatsapp_connections" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"created_by" jsonb NOT NULL,
	"state" text NOT NULL,
	"history" boolean NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"installation_id" uuid,
	"extension_generation" integer,
	"callback_id" uuid,
	"customer" text,
	"setup_link" text,
	"project" text,
	"phone_id" text,
	"business" text,
	"webhook" text,
	"active_at" timestamp with time zone,
	"replies" boolean DEFAULT false NOT NULL,
	"next_scan" timestamp with time zone,
	"scan" jsonb,
	"cleanup_requested" timestamp with time zone,
	"cleanup_confirmed" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "whatsapp_connections" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "whatsapp_consent" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"thread" uuid NOT NULL,
	"business" text NOT NULL,
	"recipient" text NOT NULL,
	"actor" jsonb NOT NULL,
	"affirmative" boolean NOT NULL,
	"given_at" timestamp with time zone NOT NULL,
	"evidence" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "whatsapp_consent" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "whatsapp_failures" (
	"workspace_id" uuid NOT NULL,
	"generation" uuid NOT NULL,
	"message_id" text NOT NULL,
	"error_code" integer,
	CONSTRAINT "whatsapp_failures_generation_message_id_pk" PRIMARY KEY("generation","message_id")
);
--> statement-breakpoint
ALTER TABLE "whatsapp_failures" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "whatsapp_messages" (
	"workspace_id" uuid NOT NULL,
	"business" text NOT NULL,
	"message_id" text NOT NULL,
	"event_id" uuid NOT NULL,
	"thread" uuid NOT NULL,
	"direction" text NOT NULL,
	"origin" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "whatsapp_messages_workspace_id_business_message_id_pk" PRIMARY KEY("workspace_id","business","message_id"),
	CONSTRAINT "whatsapp_messages_event_id_unique" UNIQUE("event_id")
);
--> statement-breakpoint
ALTER TABLE "whatsapp_messages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "whatsapp_number_claims" (
	"number_hash" text PRIMARY KEY NOT NULL,
	"workspace_id" uuid,
	"connection_id" uuid,
	CONSTRAINT "whatsapp_number_claim_connection" UNIQUE("connection_id")
);
--> statement-breakpoint
ALTER TABLE "whatsapp_number_claims" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "whatsapp_phone_periods" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"phone" text NOT NULL,
	"person" uuid NOT NULL,
	"began" timestamp with time zone NOT NULL,
	"ended" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "whatsapp_phone_periods" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "whatsapp_signup_cleanups" (
	"attempt_id" uuid PRIMARY KEY NOT NULL,
	"customer" text,
	"setup_link" text,
	"phone_id" text,
	"number_hash" text
);
--> statement-breakpoint
ALTER TABLE "whatsapp_signup_cleanups" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "whatsapp_threads" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"business" text NOT NULL,
	"recipient" text NOT NULL,
	"period" uuid NOT NULL,
	"person" uuid NOT NULL,
	CONSTRAINT "whatsapp_thread_association" UNIQUE("workspace_id","business","period")
);
--> statement-breakpoint
ALTER TABLE "whatsapp_threads" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "whatsapp_windows" (
	"workspace_id" uuid NOT NULL,
	"generation" uuid NOT NULL,
	"thread" uuid NOT NULL,
	"inbound" timestamp with time zone,
	"cutoff" timestamp with time zone,
	CONSTRAINT "whatsapp_windows_generation_thread_pk" PRIMARY KEY("generation","thread")
);
--> statement-breakpoint
ALTER TABLE "whatsapp_windows" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "webhook_receipts" ADD COLUMN "evidence" jsonb;--> statement-breakpoint
ALTER TABLE "whatsapp_attempts" ADD CONSTRAINT "whatsapp_attempts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_connections" ADD CONSTRAINT "whatsapp_connections_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_connections" ADD CONSTRAINT "whatsapp_installation_fk" FOREIGN KEY ("workspace_id","installation_id") REFERENCES "public"."extension_installations"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_consent" ADD CONSTRAINT "whatsapp_consent_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_failures" ADD CONSTRAINT "whatsapp_failures_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_messages" ADD CONSTRAINT "whatsapp_messages_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_number_claims" ADD CONSTRAINT "whatsapp_number_claims_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_number_claims" ADD CONSTRAINT "whatsapp_number_claims_connection_id_whatsapp_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."whatsapp_connections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_phone_periods" ADD CONSTRAINT "whatsapp_phone_periods_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_threads" ADD CONSTRAINT "whatsapp_threads_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_windows" ADD CONSTRAINT "whatsapp_windows_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "whatsapp_attempts_due_idx" ON "whatsapp_attempts" USING btree ("generation","next_check") WHERE "whatsapp_attempts"."next_check" is not null;--> statement-breakpoint
CREATE INDEX "whatsapp_attempts_thread_idx" ON "whatsapp_attempts" USING btree ("workspace_id","thread");--> statement-breakpoint
CREATE INDEX "whatsapp_connections_installation_idx" ON "whatsapp_connections" USING btree ("workspace_id","installation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_current_connection" ON "whatsapp_connections" USING btree ("workspace_id") WHERE "whatsapp_connections"."state" in ('setup','verified','binding','active','attention');--> statement-breakpoint
CREATE INDEX "whatsapp_consent_pair" ON "whatsapp_consent" USING btree ("workspace_id","business","recipient","recorded_at");--> statement-breakpoint
CREATE INDEX "whatsapp_failures_workspace_idx" ON "whatsapp_failures" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "whatsapp_number_claim_workspace" ON "whatsapp_number_claims" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "whatsapp_phone_periods_workspace_idx" ON "whatsapp_phone_periods" USING btree ("workspace_id","phone");--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_current_phone_period" ON "whatsapp_phone_periods" USING btree ("workspace_id","phone") WHERE "whatsapp_phone_periods"."ended" is null;--> statement-breakpoint
CREATE INDEX "whatsapp_windows_workspace_idx" ON "whatsapp_windows" USING btree ("workspace_id");--> statement-breakpoint
CREATE POLICY "whatsapp_attempts_workspace" ON "whatsapp_attempts" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("whatsapp_attempts"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("whatsapp_attempts"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "whatsapp_connections_workspace" ON "whatsapp_connections" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("whatsapp_connections"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("whatsapp_connections"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "whatsapp_consent_workspace" ON "whatsapp_consent" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("whatsapp_consent"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("whatsapp_consent"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "whatsapp_failures_workspace" ON "whatsapp_failures" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("whatsapp_failures"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("whatsapp_failures"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "whatsapp_messages_workspace" ON "whatsapp_messages" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("whatsapp_messages"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("whatsapp_messages"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "whatsapp_number_claims_workspace" ON "whatsapp_number_claims" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("whatsapp_number_claims"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("whatsapp_number_claims"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "whatsapp_phone_periods_workspace" ON "whatsapp_phone_periods" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("whatsapp_phone_periods"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("whatsapp_phone_periods"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "whatsapp_threads_workspace" ON "whatsapp_threads" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("whatsapp_threads"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("whatsapp_threads"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "whatsapp_windows_workspace" ON "whatsapp_windows" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("whatsapp_windows"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("whatsapp_windows"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);