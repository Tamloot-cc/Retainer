-- Pin the explicit destination for work already queued under recording settings,
-- including recordings that were logged and are still waiting for a transcript.
UPDATE recordings AS r
SET notes_field_id = f.id
FROM records AS e
JOIN recording_settings AS s ON s.workspace_id = e.workspace_id
JOIN fields AS f ON f.workspace_id = e.workspace_id AND f.object_type_id = e.object_type_id
  AND f.id::text = s.notes_fields ->> e.object_type_id::text
WHERE e.id = r.event_id AND e.workspace_id = r.workspace_id
  AND r.status = 'done' AND r.notes_field_id IS NULL
  AND (r.notes_status = 'pending' OR r.transcript = 'pending');
