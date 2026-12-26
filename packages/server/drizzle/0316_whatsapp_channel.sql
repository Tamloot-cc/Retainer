CREATE TABLE "whatsapp_number_chats" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"number" text NOT NULL,
	"contact" text NOT NULL,
	"contact_name" text,
	"last_message_at" timestamp with time zone NOT NULL,
	"last_inbound_at" timestamp with time zone,
	"unsaved_messages" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "whatsapp_number_chats_ws_id_uq" UNIQUE("workspace_id","id"),
	CONSTRAINT "whatsapp_number_chats_contact_uq" UNIQUE("workspace_id","number","contact")
);
--> statement-breakpoint
ALTER TABLE "whatsapp_number_chats" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "whatsapp_number_messages" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"chat_id" uuid NOT NULL,
	"key" text NOT NULL,
	"direction" text NOT NULL,
	"author" jsonb,
	"kind" text NOT NULL,
	"text" text,
	"buttons" text[] DEFAULT '{}'::text[] NOT NULL,
	"media_id" text,
	"media_type" text,
	"status" text,
	"provider_message_id" text,
	"sent_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "whatsapp_number_messages_key_uq" UNIQUE("workspace_id","key"),
	CONSTRAINT "whatsapp_number_messages_kind" CHECK ("whatsapp_number_messages"."kind" in ('text','template','attachment')),
	CONSTRAINT "whatsapp_number_messages_direction" CHECK (("whatsapp_number_messages"."direction" = 'in' and "whatsapp_number_messages"."author" is null and "whatsapp_number_messages"."status" is null) or
    ("whatsapp_number_messages"."direction" = 'out' and "whatsapp_number_messages"."author" is not null and "whatsapp_number_messages"."status" is not null
      and "whatsapp_number_messages"."status" in ('sent','failed','uncertain')))
);
--> statement-breakpoint
ALTER TABLE "whatsapp_number_messages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "whatsapp_number_chats" ADD CONSTRAINT "whatsapp_number_chats_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_number_messages" ADD CONSTRAINT "whatsapp_number_messages_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_number_messages" ADD CONSTRAINT "whatsapp_number_messages_chat_fk" FOREIGN KEY ("workspace_id","chat_id") REFERENCES "public"."whatsapp_number_chats"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "whatsapp_number_chats_recent_idx" ON "whatsapp_number_chats" USING btree ("workspace_id","last_message_at","id");--> statement-breakpoint
CREATE INDEX "whatsapp_number_messages_chat_idx" ON "whatsapp_number_messages" USING btree ("workspace_id","chat_id","sent_at","id");--> statement-breakpoint
CREATE POLICY "whatsapp_number_chats_workspace" ON "whatsapp_number_chats" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("whatsapp_number_chats"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("whatsapp_number_chats"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "whatsapp_number_messages_workspace" ON "whatsapp_number_messages" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("whatsapp_number_messages"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("whatsapp_number_messages"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);