-- A fact that cites no event now rests on its actor (rule 2.1), so the hidden
-- internal notes `remember` created for such facts are removed: their
-- citations first (the source foreign key would only clear the column), then
-- the note records and their change log, then the type itself, whose fields,
-- views, links and assertions cascade. A fact that cited only a note is left
-- citing nothing. Bump the version once per affected workspace to invalidate
-- compiled schema caches.
UPDATE workspaces SET schema_version = schema_version + 1, updated_at = now()
WHERE id IN (
  SELECT workspace_id FROM object_types WHERE universal_id = '6d2e9a41-c7f3-4b80-9e15-0a3c8d7f2b56'
);
--> statement-breakpoint
DELETE FROM fact_sources s USING records r, object_types o
WHERE s.source_record_id = r.id AND r.object_type_id = o.id
  AND o.universal_id = '6d2e9a41-c7f3-4b80-9e15-0a3c8d7f2b56';
--> statement-breakpoint
DELETE FROM record_changes c USING object_types o
WHERE c.object_type_id = o.id AND o.universal_id = '6d2e9a41-c7f3-4b80-9e15-0a3c8d7f2b56';
--> statement-breakpoint
DELETE FROM records r USING object_types o
WHERE r.object_type_id = o.id AND o.universal_id = '6d2e9a41-c7f3-4b80-9e15-0a3c8d7f2b56';
--> statement-breakpoint
DELETE FROM object_types WHERE universal_id = '6d2e9a41-c7f3-4b80-9e15-0a3c8d7f2b56';
