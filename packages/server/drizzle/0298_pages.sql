CREATE TABLE "page_link_records" (
	"workspace_id" uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"record_id" uuid NOT NULL,
	"parameter" text,
	"is_recipient" boolean NOT NULL,
	CONSTRAINT "page_link_records_pkey" PRIMARY KEY("link_id","position")
);
--> statement-breakpoint
ALTER TABLE "page_link_records" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "page_links" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"page_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"token" text NOT NULL,
	"submit_ref" text NOT NULL,
	"submit_key" text NOT NULL,
	"label" text,
	"data" jsonb NOT NULL,
	"expires_at" timestamp with time zone,
	"created_by" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" jsonb,
	CONSTRAINT "page_links_workspace_id_key" UNIQUE("workspace_id","id"),
	CONSTRAINT "page_links_pin_key" UNIQUE("workspace_id","page_id","version","id")
);
--> statement-breakpoint
ALTER TABLE "page_links" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "page_previews" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"page_id" uuid NOT NULL,
	"token" text NOT NULL,
	"html" text NOT NULL,
	"data" jsonb NOT NULL,
	"created_by" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "page_previews" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "page_submissions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"page_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"link_id" uuid NOT NULL,
	"attempt" text NOT NULL,
	"digest" text NOT NULL,
	"answers" jsonb NOT NULL,
	"received_by" jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"deleted_at" timestamp with time zone,
	"deleted_by" jsonb,
	CONSTRAINT "page_submissions_retry_key" UNIQUE("link_id","attempt","digest")
);
--> statement-breakpoint
ALTER TABLE "page_submissions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "page_versions" (
	"workspace_id" uuid NOT NULL,
	"page_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"title" text NOT NULL,
	"html" text NOT NULL,
	"parameters" jsonb NOT NULL,
	"revision" integer NOT NULL,
	"published_by" jsonb NOT NULL,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "page_versions_pkey" PRIMARY KEY("workspace_id","page_id","version")
);
--> statement-breakpoint
ALTER TABLE "page_versions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "pages" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"title" text NOT NULL,
	"html" text NOT NULL,
	"parameters" jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"version" integer,
	"published" boolean DEFAULT false NOT NULL,
	"created_by" jsonb NOT NULL,
	"updated_by" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	"deleted_by" jsonb,
	CONSTRAINT "pages_workspace_id_key" UNIQUE("workspace_id","id"),
	CONSTRAINT "pages_published" CHECK (not "pages"."published" or "pages"."version" is not null),
	CONSTRAINT "pages_deleted_offline" CHECK ("pages"."deleted_at" is null or not "pages"."published")
);
--> statement-breakpoint
ALTER TABLE "pages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "page_link_records" ADD CONSTRAINT "page_link_records_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_link_records" ADD CONSTRAINT "page_link_records_link_fk" FOREIGN KEY ("workspace_id","link_id") REFERENCES "public"."page_links"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_links" ADD CONSTRAINT "page_links_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_links" ADD CONSTRAINT "page_links_version_fk" FOREIGN KEY ("workspace_id","page_id","version") REFERENCES "public"."page_versions"("workspace_id","page_id","version") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_previews" ADD CONSTRAINT "page_previews_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_previews" ADD CONSTRAINT "page_previews_page_fk" FOREIGN KEY ("workspace_id","page_id") REFERENCES "public"."pages"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_submissions" ADD CONSTRAINT "page_submissions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_submissions" ADD CONSTRAINT "page_submissions_link_fk" FOREIGN KEY ("workspace_id","page_id","version","link_id") REFERENCES "public"."page_links"("workspace_id","page_id","version","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_versions" ADD CONSTRAINT "page_versions_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_versions" ADD CONSTRAINT "page_versions_page_fk" FOREIGN KEY ("workspace_id","page_id") REFERENCES "public"."pages"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pages" ADD CONSTRAINT "pages_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "page_link_records_recipient_key" ON "page_link_records" USING btree ("link_id") WHERE "page_link_records"."is_recipient";--> statement-breakpoint
CREATE INDEX "page_link_records_record_idx" ON "page_link_records" USING btree ("workspace_id","record_id");--> statement-breakpoint
CREATE UNIQUE INDEX "page_links_token_key" ON "page_links" USING btree ("token");--> statement-breakpoint
CREATE UNIQUE INDEX "page_links_submit_ref_key" ON "page_links" USING btree ("submit_ref");--> statement-breakpoint
CREATE INDEX "page_links_page_created_idx" ON "page_links" USING btree ("page_id","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "page_previews_token_key" ON "page_previews" USING btree ("token");--> statement-breakpoint
CREATE INDEX "page_previews_page_idx" ON "page_previews" USING btree ("page_id");--> statement-breakpoint
CREATE INDEX "page_previews_expiry_idx" ON "page_previews" USING btree ("workspace_id","expires_at");--> statement-breakpoint
CREATE INDEX "page_submissions_received_idx" ON "page_submissions" USING btree ("workspace_id","received_at","id");--> statement-breakpoint
CREATE INDEX "page_submissions_page_idx" ON "page_submissions" USING btree ("page_id","received_at","id");--> statement-breakpoint
CREATE INDEX "page_submissions_link_idx" ON "page_submissions" USING btree ("link_id","received_at","id");--> statement-breakpoint
CREATE INDEX "page_versions_page_idx" ON "page_versions" USING btree ("page_id");--> statement-breakpoint
CREATE INDEX "pages_workspace_created_idx" ON "pages" USING btree ("workspace_id","created_at","id");--> statement-breakpoint
CREATE POLICY "page_link_records_workspace" ON "page_link_records" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("page_link_records"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("page_link_records"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "page_links_workspace" ON "page_links" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("page_links"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("page_links"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "page_previews_workspace" ON "page_previews" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("page_previews"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("page_previews"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "page_submissions_workspace" ON "page_submissions" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("page_submissions"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("page_submissions"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "page_versions_workspace" ON "page_versions" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("page_versions"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("page_versions"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "pages_workspace" ON "pages" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("pages"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("pages"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);