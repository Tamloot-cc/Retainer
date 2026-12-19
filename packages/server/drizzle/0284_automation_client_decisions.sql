CREATE TABLE "automation_access_notices" (
	"workspace_id" uuid NOT NULL,
	"candidate_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"queued_at" timestamp with time zone,
	CONSTRAINT "automation_access_notices_workspace_id_candidate_id_owner_id_kind_pk" PRIMARY KEY("workspace_id","candidate_id","owner_id","kind"),
	CONSTRAINT "automation_access_notices_kind_ck" CHECK ("automation_access_notices"."kind" in ('job','voice'))
);
--> statement-breakpoint
ALTER TABLE "automation_access_notices" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "automation_client_approvals" (
	"workspace_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"client_id" text NOT NULL,
	CONSTRAINT "automation_client_approvals_workspace_id_user_id_client_id_pk" PRIMARY KEY("workspace_id","user_id","client_id")
);
--> statement-breakpoint
ALTER TABLE "automation_client_approvals" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "automation_access_notices" ADD CONSTRAINT "automation_access_notices_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_client_approvals" ADD CONSTRAINT "automation_client_approvals_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_client_approvals" ADD CONSTRAINT "automation_client_approvals_consent_fk" FOREIGN KEY ("client_id","user_id","workspace_id") REFERENCES "public"."oauth_consents"("client_id","user_id","reference_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "automation_access_notices_due_idx" ON "automation_access_notices" USING btree ("created_at") WHERE "automation_access_notices"."queued_at" is null;--> statement-breakpoint
CREATE POLICY "automation_access_notices_workspace" ON "automation_access_notices" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("automation_access_notices"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("automation_access_notices"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "automation_access_notices_control" ON "automation_access_notices" AS PERMISSIVE FOR SELECT TO "retainer_control" USING (true);--> statement-breakpoint
CREATE POLICY "automation_client_approvals_read" ON "automation_client_approvals" AS PERMISSIVE FOR SELECT TO "retainer_app" USING ("automation_client_approvals"."workspace_id"=nullif(current_setting('app.workspace_id',true),'')::uuid);--> statement-breakpoint
CREATE POLICY "automation_client_approvals_lock" ON "automation_client_approvals" AS PERMISSIVE FOR UPDATE TO "retainer_app" USING ("automation_client_approvals"."workspace_id"=nullif(current_setting('app.workspace_id',true),'')::uuid) WITH CHECK (false);--> statement-breakpoint
CREATE POLICY "automation_client_approvals_control" ON "automation_client_approvals" AS PERMISSIVE FOR ALL TO "retainer_control" USING (true) WITH CHECK (true);