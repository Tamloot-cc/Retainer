CREATE TABLE "resend_inbox_address_checks" (
	"workspace_id" uuid NOT NULL,
	"actor_id" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"count" integer NOT NULL,
	CONSTRAINT "resend_inbox_address_checks_workspace_id_actor_id_pk" PRIMARY KEY("workspace_id","actor_id")
);
--> statement-breakpoint
ALTER TABLE "resend_inbox_address_checks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "resend_inbox_addresses" (
	"workspace_id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"domain" text NOT NULL,
	CONSTRAINT "resend_inbox_addresses_name" UNIQUE("name")
);
--> statement-breakpoint
ALTER TABLE "resend_inbox_addresses" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "resend_inbox_address_checks" ADD CONSTRAINT "resend_inbox_address_checks_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "resend_inbox_addresses" ADD CONSTRAINT "resend_inbox_addresses_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "resend_inbox_address_checks_workspace" ON "resend_inbox_address_checks" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("resend_inbox_address_checks"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("resend_inbox_address_checks"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "resend_inbox_addresses_workspace" ON "resend_inbox_addresses" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("resend_inbox_addresses"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("resend_inbox_addresses"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);