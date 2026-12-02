CREATE TABLE "recording_parts" (
	"workspace_id" uuid NOT NULL,
	"recording_id" uuid NOT NULL,
	"index" integer NOT NULL,
	"bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	"storage_id" text NOT NULL,
	"object_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recording_parts_workspace_id_recording_id_index_pk" PRIMARY KEY("workspace_id","recording_id","index"),
	CONSTRAINT "recording_parts_object_key_uq" UNIQUE("object_key"),
	CONSTRAINT "recording_parts_bytes" CHECK ("recording_parts"."bytes">0 and "recording_parts"."bytes"<=8388608),
	CONSTRAINT "recording_parts_index" CHECK ("recording_parts"."index">=0 and "recording_parts"."index"<2000)
);
--> statement-breakpoint
ALTER TABLE "recording_parts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "recording_settings" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"event_type_id" uuid,
	"keep_audio_days" integer,
	"updated_by" jsonb,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recording_settings_keep" CHECK ("recording_settings"."keep_audio_days" is null or "recording_settings"."keep_audio_days" in (30,90))
);
--> statement-breakpoint
ALTER TABLE "recording_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "recordings" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"owner" text NOT NULL,
	"actor" jsonb NOT NULL,
	"client_recording_id" text NOT NULL,
	"source" text NOT NULL,
	"intake" text DEFAULT 'parts' NOT NULL,
	"provider_ref" jsonb,
	"status" text DEFAULT 'open' NOT NULL,
	"error" text,
	"due_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"fence" bigint DEFAULT 0 NOT NULL,
	"transcript" text DEFAULT 'pending' NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"duration_ms" integer,
	"title" text,
	"participants" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"attendee_names" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"about" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"meeting" jsonb,
	"calendar_entry" uuid,
	"media_type" text NOT NULL,
	"storage_id" text NOT NULL,
	"audio_key" text,
	"audio_bytes" bigint,
	"audio_sha256" text,
	"audio_erased_at" timestamp with time zone,
	"partial" boolean DEFAULT false NOT NULL,
	"part_count" integer,
	"seal_hash" text,
	"sealed_at" timestamp with time zone,
	"activity_at" timestamp with time zone DEFAULT now() NOT NULL,
	"speakers" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"provider_speaker_names" jsonb,
	"turns" jsonb,
	"language" text,
	"attempt_id" uuid,
	"event_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recordings_ws_id_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "recordings_client_uq" UNIQUE("workspace_id","owner","client_recording_id"),
	CONSTRAINT "recordings_audio_key_uq" UNIQUE("audio_key"),
	CONSTRAINT "recordings_source" CHECK ("recordings"."source" in ('web','upload','desktop','extension','ios')),
	CONSTRAINT "recordings_intake" CHECK ("recordings"."intake" in ('parts','recall')),
	CONSTRAINT "recordings_status" CHECK ("recordings"."status" in ('open','sealed','joined','failed','done','discarded')),
	CONSTRAINT "recordings_error" CHECK (("recordings"."status"='failed') = ("recordings"."error" is not null) and ("recordings"."error" is null or "recordings"."error" in ('missing_parts','join_failed','provider_failed','transcription_failed','cannot_log','owner_left'))),
	CONSTRAINT "recordings_transcript" CHECK ("recordings"."transcript" in ('pending','ready','failed','off')),
	CONSTRAINT "recordings_done" CHECK (("recordings"."status"='done') = ("recordings"."event_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "recordings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "transcription_attempts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"recording_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"state" text DEFAULT 'sending' NOT NULL,
	"provider_id" text,
	"request_id" text,
	"audio_seconds" integer NOT NULL,
	"refusals" integer DEFAULT 0 NOT NULL,
	"delete_due_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "transcription_attempts_ws_id_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "transcription_attempts_state" CHECK ("transcription_attempts"."state" in ('sending','sent','unknown','refused','done','failed','abandoned'))
);
--> statement-breakpoint
ALTER TABLE "transcription_attempts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "recording_parts" ADD CONSTRAINT "recording_parts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recording_parts" ADD CONSTRAINT "recording_parts_recording_fk" FOREIGN KEY ("workspace_id","recording_id") REFERENCES "public"."recordings"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recording_settings" ADD CONSTRAINT "recording_settings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recordings" ADD CONSTRAINT "recordings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transcription_attempts" ADD CONSTRAINT "transcription_attempts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transcription_attempts" ADD CONSTRAINT "transcription_attempts_recording_fk" FOREIGN KEY ("workspace_id","recording_id") REFERENCES "public"."recordings"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "recordings_due_idx" ON "recordings" USING btree ("due_at") WHERE "recordings"."status" in ('open','sealed','joined') or ("recordings"."status"='done' and "recordings"."transcript"='pending');--> statement-breakpoint
CREATE INDEX "recordings_owner_idx" ON "recordings" USING btree ("workspace_id","owner","created_at");--> statement-breakpoint
CREATE INDEX "recordings_event_idx" ON "recordings" USING btree ("workspace_id","event_id");--> statement-breakpoint
CREATE INDEX "recordings_calendar_idx" ON "recordings" USING btree ("workspace_id","calendar_entry");--> statement-breakpoint
CREATE INDEX "transcription_attempts_recording_idx" ON "transcription_attempts" USING btree ("workspace_id","recording_id");--> statement-breakpoint
CREATE INDEX "transcription_attempts_delete_idx" ON "transcription_attempts" USING btree ("delete_due_at") WHERE "transcription_attempts"."delete_due_at" is not null;--> statement-breakpoint
CREATE INDEX "transcription_attempts_usage_idx" ON "transcription_attempts" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE POLICY "recording_parts_workspace" ON "recording_parts" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("recording_parts"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("recording_parts"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "recording_settings_workspace" ON "recording_settings" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("recording_settings"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("recording_settings"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "recordings_workspace" ON "recordings" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("recordings"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("recordings"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "transcription_attempts_workspace" ON "transcription_attempts" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("transcription_attempts"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("transcription_attempts"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);