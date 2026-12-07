-- Pin the existing explicit notes destination for logged events whose recording
-- still needs notes, including recordings that can be transcribed on request.
WITH unfinished AS (
  SELECT r.id, r.workspace_id, coalesce(r.event_id, c.event_id) AS event_id
  FROM recordings AS r
  LEFT JOIN customer_conversations AS c ON c.workspace_id = r.workspace_id
    AND c.id = r.id AND r.source = 'call' AND r.event_id IS NULL
  WHERE r.notes_field_id IS NULL AND (
    (r.status = 'done' AND (
      r.notes_status = 'pending'
      OR (r.notes_status = 'off' AND (
        r.transcript = 'pending'
        OR (r.transcript IN ('failed', 'off') AND r.audio_key IS NOT NULL)
      ))
    ))
    OR (r.status IN ('open', 'sealed', 'joined', 'failed') AND c.event_id IS NOT NULL)
  )
)
UPDATE recordings AS r
SET notes_field_id = f.id
FROM unfinished AS pending
JOIN records AS e ON e.id = pending.event_id AND e.workspace_id = pending.workspace_id
JOIN recording_settings AS s ON s.workspace_id = e.workspace_id
JOIN fields AS f ON f.workspace_id = e.workspace_id AND f.object_type_id = e.object_type_id
  AND f.id::text = s.notes_fields ->> e.object_type_id::text
WHERE r.id = pending.id AND r.notes_field_id IS NULL;
