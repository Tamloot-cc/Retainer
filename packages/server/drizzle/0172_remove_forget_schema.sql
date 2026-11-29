ALTER TABLE "deletion_audit_log" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "event_identity_tombstones" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "suppressions" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "deletion_audit_log" CASCADE;--> statement-breakpoint
DROP TABLE "event_identity_tombstones" CASCADE;--> statement-breakpoint
DROP POLICY "source_participants_workspace" ON "source_participants" CASCADE;--> statement-breakpoint
DROP TABLE "source_participants" CASCADE;--> statement-breakpoint
DROP TABLE "suppressions" CASCADE;--> statement-breakpoint
ALTER TABLE "event_links" DROP CONSTRAINT "event_links_unmatched_reason";--> statement-breakpoint
ALTER TABLE "record_changes" DROP CONSTRAINT "record_changes_operation";--> statement-breakpoint
ALTER TABLE "routine_runs" DROP CONSTRAINT "routine_runs_status";--> statement-breakpoint
ALTER TABLE "source_items" DROP CONSTRAINT "source_items_erased_identity";--> statement-breakpoint
ALTER TABLE "source_items" DROP CONSTRAINT "source_items_state";--> statement-breakpoint
ALTER TABLE "source_items" ALTER COLUMN "external_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "event_links" ADD CONSTRAINT "event_links_unmatched_reason" CHECK ("event_links"."unmatched_reason" in ('no_match', 'phone_only', 'deleted_record', 'ambiguous'));--> statement-breakpoint
ALTER TABLE "record_changes" ADD CONSTRAINT "record_changes_operation" CHECK ("record_changes"."operation" in ('create','update','links','delete','merge','retract','supersede','review','schema'));--> statement-breakpoint
ALTER TABLE "routine_runs" ADD CONSTRAINT "routine_runs_status" CHECK ("routine_runs"."status" in ('queued', 'held', 'running', 'waiting', 'succeeded', 'failed', 'skipped', 'expired', 'stopped', 'diverged', 'budget_exhausted', 'discarded'));--> statement-breakpoint
ALTER TABLE "source_items" ADD CONSTRAINT "source_items_state" CHECK ("source_items"."state" in ('reserved','live','unavailable','deleted','retracted'));