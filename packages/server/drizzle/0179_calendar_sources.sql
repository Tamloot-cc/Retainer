CREATE TABLE "calendar_sources" (
	"workspace_id" uuid NOT NULL,
	"calendar_id" uuid NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"is_primary" boolean DEFAULT false NOT NULL,
	"mode" text NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "calendar_sources_calendar_id_key_pk" PRIMARY KEY("calendar_id","key"),
	CONSTRAINT "calendar_sources_mode" CHECK ("calendar_sources"."mode" in ('import','busy','off'))
);
--> statement-breakpoint
ALTER TABLE "calendar_sources" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "calendar_copies" ADD COLUMN "source" text;--> statement-breakpoint
ALTER TABLE "calendars" ADD COLUMN "sources_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "calendars" ADD COLUMN "sources_listed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "calendar_sources" ADD CONSTRAINT "calendar_sources_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_sources" ADD CONSTRAINT "calendar_sources_calendar_fk" FOREIGN KEY ("workspace_id","calendar_id") REFERENCES "public"."calendars"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "calendar_sources_primary_uq" ON "calendar_sources" USING btree ("calendar_id") WHERE "calendar_sources"."is_primary";--> statement-breakpoint
CREATE INDEX "calendar_sources_workspace_idx" ON "calendar_sources" USING btree ("workspace_id","calendar_id");--> statement-breakpoint
CREATE POLICY "calendar_sources_workspace" ON "calendar_sources" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("calendar_sources"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("calendar_sources"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);