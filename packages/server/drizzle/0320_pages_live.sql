ALTER TABLE "page_submissions" DROP CONSTRAINT "page_submissions_link_fk";
--> statement-breakpoint
ALTER TABLE "page_links" ADD COLUMN "record_id" uuid;--> statement-breakpoint
ALTER TABLE "page_submissions" ADD COLUMN "data" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "page_versions" ADD COLUMN "object_id" uuid;--> statement-breakpoint
ALTER TABLE "page_versions" ADD COLUMN "fields" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "pages" ADD COLUMN "object_id" uuid;--> statement-breakpoint
ALTER TABLE "pages" ADD COLUMN "fields" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "pages" ADD COLUMN "previewed_record_id" uuid;--> statement-breakpoint
ALTER TABLE "page_links" ADD CONSTRAINT "page_links_page_fk" FOREIGN KEY ("workspace_id","page_id") REFERENCES "public"."pages"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_submissions" ADD CONSTRAINT "page_submissions_version_fk" FOREIGN KEY ("workspace_id","page_id","version") REFERENCES "public"."page_versions"("workspace_id","page_id","version") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "page_links_record_idx" ON "page_links" USING btree ("workspace_id","record_id");--> statement-breakpoint
ALTER TABLE "page_links" ADD CONSTRAINT "page_links_page_key" UNIQUE("workspace_id","page_id","id");