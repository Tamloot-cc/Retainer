-- Removing `forget`, PR 2 (docs/specs/remove-forget.md §7). PR 1 stopped
-- writing what `forget` left behind; this rewrites those rows and removes its
-- database privileges. The next migration drops its tables and check values.

-- 1. Leftover rows. A suppressed participant link has no handle and no
-- record, so it goes rather than being relabelled.
UPDATE "routine_runs" SET "status" = 'stopped' WHERE "status" = 'erased';
--> statement-breakpoint
UPDATE "record_changes" SET "operation" = 'delete' WHERE "operation" = 'forget';
--> statement-breakpoint
UPDATE "extension_jobs"
  SET "change_snapshot" = jsonb_set("change_snapshot", '{operation}', '"delete"')
  WHERE "change_snapshot"->>'operation' = 'forget';
--> statement-breakpoint
DELETE FROM "event_links" WHERE "unmatched_reason" = 'suppressed';
--> statement-breakpoint

-- 2. Erased source items. Jobs and files keep their rows without the source
-- (those two keys do not cascade); receipts, revisions, tasks, participants
-- and webhook receipts go with the item.
UPDATE "extension_jobs" SET "source_item_id" = NULL
  WHERE ("workspace_id", "source_item_id") IN
    (SELECT "workspace_id", "id" FROM "source_items" WHERE "state" = 'erased');
--> statement-breakpoint
UPDATE "files" SET "source_item_id" = NULL
  WHERE ("workspace_id", "source_item_id") IN
    (SELECT "workspace_id", "id" FROM "source_items" WHERE "state" = 'erased');
--> statement-breakpoint
DELETE FROM "source_items" WHERE "state" = 'erased';
--> statement-breakpoint

-- 3. The erasure role: its function, its exception in the seven private row
-- policies, and its grants. The workspace and person checks stay as they are.
DROP FUNCTION "public"."retainer_erase_private_derivatives"(uuid, uuid[]);
--> statement-breakpoint
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'records', 'facts', 'fact_sources', 'field_assertions', 'event_records', 'event_links',
    'idempotency_keys'
  ] LOOP
    EXECUTE format(
      'ALTER POLICY private_to_user ON public.%I '
      'USING (private_to_user IS NULL OR private_to_user = public.retainer_current_user_id())',
      t
    );
  END LOOP;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'retainer_erasure') THEN
    REVOKE ALL ON "records", "event_records", "facts", "fact_sources", "idempotency_keys"
      FROM retainer_erasure;
    REVOKE USAGE ON SCHEMA public FROM retainer_erasure;
  END IF;
  -- The role itself stays. Roles belong to the cluster, and databases on it
  -- migrate concurrently (tests, or several workspaces' databases): dropping
  -- it here races with another database's 0042 granting or recreating it.
  -- With no privileges left it can do nothing; an administrator may drop it
  -- once every database on the cluster has applied this migration.
END
$$;
--> statement-breakpoint

-- 4. Only `forget` deleted comments; removing one is a soft delete.
REVOKE DELETE ON "comments" FROM retainer_app;
--> statement-breakpoint

-- 5. An event's channel and external ID can no longer be cleared.
CREATE OR REPLACE FUNCTION "public"."retainer_check_event_record"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.record_id IS DISTINCT FROM OLD.record_id
      OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
      OR NEW.occurred_at IS DISTINCT FROM OLD.occurred_at
      OR NEW.channel IS DISTINCT FROM OLD.channel
      OR NEW.external_id IS DISTINCT FROM OLD.external_id THEN
      RAISE EXCEPTION 'event_records columns are immutable' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.records r
    JOIN public.object_types o ON o.id = r.object_type_id AND o.workspace_id = r.workspace_id
    WHERE r.id = NEW.record_id AND r.workspace_id = NEW.workspace_id AND o.class = 'event'
  ) THEN
    RAISE EXCEPTION 'record % is not an event record', NEW.record_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
