ALTER TABLE "schema_changes" ADD COLUMN "workspace_bindings" jsonb;--> statement-breakpoint
ALTER TABLE "schema_changes" ADD COLUMN "workspace_bindings_review" jsonb;--> statement-breakpoint
ALTER TABLE "schema_changes" ADD COLUMN "issues" jsonb;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "workspace_bindings" jsonb;