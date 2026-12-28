DROP POLICY "page_link_records_workspace" ON "page_link_records" CASCADE;--> statement-breakpoint
DROP TABLE "page_link_records" CASCADE;--> statement-breakpoint
ALTER TABLE "page_links" DROP CONSTRAINT "page_links_pin_key";--> statement-breakpoint
ALTER TABLE "page_links" DROP CONSTRAINT "page_links_version_fk";
--> statement-breakpoint
ALTER TABLE "page_submissions" ALTER COLUMN "data" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "page_submissions" ADD CONSTRAINT "page_submissions_page_link_fk" FOREIGN KEY ("workspace_id","page_id","link_id") REFERENCES "public"."page_links"("workspace_id","page_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "page_links_open_key" ON "page_links" USING btree ("page_id",coalesce("record_id", '00000000-0000-0000-0000-000000000000'::uuid)) WHERE "page_links"."revoked_at" is null;--> statement-breakpoint
ALTER TABLE "page_links" DROP COLUMN "version";--> statement-breakpoint
ALTER TABLE "page_links" DROP COLUMN "label";--> statement-breakpoint
ALTER TABLE "page_links" DROP COLUMN "data";--> statement-breakpoint
ALTER TABLE "page_links" DROP COLUMN "expires_at";--> statement-breakpoint
ALTER TABLE "page_versions" DROP COLUMN "parameters";--> statement-breakpoint
ALTER TABLE "pages" DROP COLUMN "parameters";