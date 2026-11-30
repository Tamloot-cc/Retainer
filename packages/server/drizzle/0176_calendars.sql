CREATE TABLE "calendar_busy" (
	"workspace_id" uuid NOT NULL,
	"calendar_id" uuid NOT NULL,
	"source_item_id" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	CONSTRAINT "calendar_busy_calendar_id_source_item_id_pk" PRIMARY KEY("calendar_id","source_item_id")
);
--> statement-breakpoint
ALTER TABLE "calendar_busy" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "calendar_copies" (
	"workspace_id" uuid NOT NULL,
	"calendar_id" uuid NOT NULL,
	"source_item_id" text NOT NULL,
	"meeting_key" text,
	"observation" bigint NOT NULL,
	"provider_updated_at" timestamp with time zone,
	"seen_at" timestamp with time zone NOT NULL,
	"starts_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"state" text NOT NULL,
	"authority" boolean DEFAULT false NOT NULL,
	"response" text,
	"details" jsonb,
	CONSTRAINT "calendar_copies_calendar_id_source_item_id_pk" PRIMARY KEY("calendar_id","source_item_id"),
	CONSTRAINT "calendar_copies_state" CHECK ("calendar_copies"."state" in ('live','frozen','busy','withdrawn','cancelled','private','unmatched'))
);
--> statement-breakpoint
ALTER TABLE "calendar_copies" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "calendar_entries" (
	"workspace_id" uuid NOT NULL,
	"record_id" uuid PRIMARY KEY NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"show_as" text NOT NULL,
	CONSTRAINT "calendar_entries_tenant_uq" UNIQUE("workspace_id","record_id"),
	CONSTRAINT "calendar_entries_interval" CHECK ("calendar_entries"."ends_at" >= "calendar_entries"."starts_at")
);
--> statement-breakpoint
ALTER TABLE "calendar_entries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "calendar_entry_calendars" (
	"workspace_id" uuid NOT NULL,
	"calendar_id" uuid NOT NULL,
	"record_id" uuid NOT NULL,
	"response" text,
	CONSTRAINT "calendar_entry_calendars_calendar_id_record_id_pk" PRIMARY KEY("calendar_id","record_id")
);
--> statement-breakpoint
ALTER TABLE "calendar_entry_calendars" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "calendar_meetings" (
	"workspace_id" uuid NOT NULL,
	"key" text NOT NULL,
	"record_id" uuid,
	"suppressed" boolean DEFAULT false NOT NULL,
	"private" boolean DEFAULT false NOT NULL,
	CONSTRAINT "calendar_meetings_workspace_id_key_pk" PRIMARY KEY("workspace_id","key"),
	CONSTRAINT "calendar_meetings_record_uq" UNIQUE("record_id")
);
--> statement-breakpoint
ALTER TABLE "calendar_meetings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "calendar_observations" (
	"workspace_id" uuid NOT NULL,
	"calendar_id" uuid NOT NULL,
	"token" bigint NOT NULL,
	"generation" integer NOT NULL,
	"covered_from" timestamp with time zone,
	"covered_to" timestamp with time zone,
	"closed_at" timestamp with time zone,
	CONSTRAINT "calendar_observations_calendar_id_token_pk" PRIMARY KEY("calendar_id","token")
);
--> statement-breakpoint
ALTER TABLE "calendar_observations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "calendars" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"owner_id" text,
	"owner_email" text,
	"record_id" uuid,
	"name" text NOT NULL,
	"time_zone" text,
	"installation_id" uuid NOT NULL,
	"connection_id" uuid,
	"source_account_id" uuid,
	"resource_key" text,
	"sync_interval" integer,
	"synced_at" timestamp with time zone,
	"covered_from" timestamp with time zone,
	"covered_to" timestamp with time zone,
	"state" text NOT NULL,
	"observation" bigint DEFAULT 0 NOT NULL,
	"completed_observation" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "calendars_tenant_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "calendars_resource_uq" UNIQUE("workspace_id","installation_id","resource_key"),
	CONSTRAINT "calendars_account_uq" UNIQUE("workspace_id","installation_id","owner_id","source_account_id"),
	CONSTRAINT "calendars_state" CHECK ("calendars"."state" in ('syncing','active','disconnected')),
	CONSTRAINT "calendars_shape" CHECK ((
    "calendars"."kind"='member' and "calendars"."owner_id" is not null and "calendars"."owner_email" is not null and
      "calendars"."connection_id" is not null and "calendars"."source_account_id" is not null and "calendars"."sync_interval" > 0
    ) or ("calendars"."kind"='resource' and "calendars"."owner_id" is null and "calendars"."connection_id" is null and "calendars"."resource_key" is not null))
);
--> statement-breakpoint
ALTER TABLE "calendars" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "object_types" DROP CONSTRAINT "object_types_class";--> statement-breakpoint
ALTER TABLE "event_links" ADD COLUMN "response" text;--> statement-breakpoint
ALTER TABLE "routine_versions" ADD COLUMN "account_owner" jsonb;--> statement-breakpoint
ALTER TABLE "calendar_busy" ADD CONSTRAINT "calendar_busy_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_busy" ADD CONSTRAINT "calendar_busy_calendar_fk" FOREIGN KEY ("workspace_id","calendar_id") REFERENCES "public"."calendars"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_copies" ADD CONSTRAINT "calendar_copies_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_copies" ADD CONSTRAINT "calendar_copies_calendar_fk" FOREIGN KEY ("workspace_id","calendar_id") REFERENCES "public"."calendars"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_entries" ADD CONSTRAINT "calendar_entries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_entries" ADD CONSTRAINT "calendar_entries_record_fk" FOREIGN KEY ("workspace_id","record_id") REFERENCES "public"."records"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_entry_calendars" ADD CONSTRAINT "calendar_entry_calendars_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_entry_calendars" ADD CONSTRAINT "calendar_entry_calendars_calendar_fk" FOREIGN KEY ("workspace_id","calendar_id") REFERENCES "public"."calendars"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_entry_calendars" ADD CONSTRAINT "calendar_entry_calendars_entry_fk" FOREIGN KEY ("workspace_id","record_id") REFERENCES "public"."calendar_entries"("workspace_id","record_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_meetings" ADD CONSTRAINT "calendar_meetings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_observations" ADD CONSTRAINT "calendar_observations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_observations" ADD CONSTRAINT "calendar_observations_calendar_fk" FOREIGN KEY ("workspace_id","calendar_id") REFERENCES "public"."calendars"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendars" ADD CONSTRAINT "calendars_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendars" ADD CONSTRAINT "calendars_installation_fk" FOREIGN KEY ("workspace_id","installation_id") REFERENCES "public"."extension_installations"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendars" ADD CONSTRAINT "calendars_connection_fk" FOREIGN KEY ("workspace_id","installation_id","connection_id") REFERENCES "public"."extension_connections"("workspace_id","installation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendars" ADD CONSTRAINT "calendars_source_account_fk" FOREIGN KEY ("workspace_id","source_account_id") REFERENCES "public"."source_accounts"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "calendar_busy_window_idx" ON "calendar_busy" USING btree ("calendar_id","starts_at","ends_at");--> statement-breakpoint
CREATE INDEX "calendar_copies_meeting_idx" ON "calendar_copies" USING btree ("workspace_id","meeting_key");--> statement-breakpoint
CREATE INDEX "calendar_copies_window_idx" ON "calendar_copies" USING btree ("calendar_id","starts_at","ends_at");--> statement-breakpoint
CREATE INDEX "calendar_entries_interval_idx" ON "calendar_entries" USING btree ("workspace_id","starts_at","ends_at");--> statement-breakpoint
CREATE INDEX "calendar_entry_calendars_entry_idx" ON "calendar_entry_calendars" USING btree ("workspace_id","record_id");--> statement-breakpoint
CREATE INDEX "calendars_connection_idx" ON "calendars" USING btree ("workspace_id","connection_id");--> statement-breakpoint
CREATE INDEX "calendars_member_idx" ON "calendars" USING btree ("workspace_id","owner_id");--> statement-breakpoint
ALTER TABLE "event_links" ADD CONSTRAINT "event_links_response" CHECK ("event_links"."response" is null or ("event_links"."link" = 'participant' and "event_links"."response" in ('accepted', 'declined', 'tentative', 'needs_action')));--> statement-breakpoint
ALTER TABLE "object_types" ADD CONSTRAINT "object_types_class" CHECK ("object_types"."class" in ('entity', 'event', 'calendar'));--> statement-breakpoint
CREATE POLICY "calendar_busy_workspace" ON "calendar_busy" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("calendar_busy"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("calendar_busy"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "calendar_copies_workspace" ON "calendar_copies" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("calendar_copies"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("calendar_copies"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "calendar_entries_workspace" ON "calendar_entries" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("calendar_entries"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("calendar_entries"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "calendar_entry_calendars_workspace" ON "calendar_entry_calendars" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("calendar_entry_calendars"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("calendar_entry_calendars"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "calendar_meetings_workspace" ON "calendar_meetings" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("calendar_meetings"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("calendar_meetings"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "calendar_observations_workspace" ON "calendar_observations" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("calendar_observations"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("calendar_observations"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "calendars_workspace" ON "calendars" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("calendars"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("calendars"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);