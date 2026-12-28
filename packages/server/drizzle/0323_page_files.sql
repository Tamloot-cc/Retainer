CREATE TABLE "page_files" (
	"workspace_id" uuid NOT NULL,
	"page_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	CONSTRAINT "page_files_pkey" PRIMARY KEY("workspace_id","page_id","file_id")
);
--> statement-breakpoint
ALTER TABLE "page_files" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "page_previews" ADD COLUMN "files" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "page_versions" ADD COLUMN "files" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "pages" ADD COLUMN "files" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "page_files" ADD CONSTRAINT "page_files_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_files" ADD CONSTRAINT "page_files_page_fk" FOREIGN KEY ("workspace_id","page_id") REFERENCES "public"."pages"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_files" ADD CONSTRAINT "page_files_file_fk" FOREIGN KEY ("workspace_id","file_id") REFERENCES "public"."files"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "page_files_file_idx" ON "page_files" USING btree ("workspace_id","file_id");--> statement-breakpoint
CREATE POLICY "page_files_workspace" ON "page_files" AS PERMISSIVE FOR ALL TO "retainer_app" USING ("page_files"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid) WITH CHECK ("page_files"."workspace_id" = nullif(current_setting('app.workspace_id', true), '')::uuid);