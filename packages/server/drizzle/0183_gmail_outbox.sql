CREATE TABLE "gmail_outbox" (
	"workspace_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"installation_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"action" text NOT NULL,
	"state" text NOT NULL,
	"draft_id" text NOT NULL,
	"provider_message_id" text NOT NULL,
	"provider_thread_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gmail_outbox_pk" PRIMARY KEY("workspace_id","job_id"),
	CONSTRAINT "gmail_outbox_action_ck" CHECK ("gmail_outbox"."action" in ('draft','send')),
	CONSTRAINT "gmail_outbox_state_ck" CHECK ("gmail_outbox"."state" in ('drafted','sending','sent'))
);
--> statement-breakpoint
ALTER TABLE "gmail_outbox" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "gmail_outbox" ADD CONSTRAINT "gmail_outbox_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gmail_outbox" ADD CONSTRAINT "gmail_outbox_connection_fk" FOREIGN KEY ("workspace_id","installation_id","connection_id") REFERENCES "public"."extension_connections"("workspace_id","installation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gmail_outbox" ADD CONSTRAINT "gmail_outbox_job_fk" FOREIGN KEY ("workspace_id","job_id") REFERENCES "public"."extension_jobs"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gmail_outbox_connection_idx" ON "gmail_outbox" USING btree ("connection_id");--> statement-breakpoint
CREATE POLICY "gmail_outbox_workspace" ON "gmail_outbox" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("gmail_outbox"."workspace_id"=nullif(current_setting('app.workspace_id',true),'')::uuid) WITH CHECK ("gmail_outbox"."workspace_id"=nullif(current_setting('app.workspace_id',true),'')::uuid);