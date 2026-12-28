-- Custom data migration, scaffolded through drizzle-kit generate --custom.
-- Pages read their record live (docs/specs/pages-agent-first.md §3). A page keeps the
-- record type and fields of its recipient parameter, or of its first record parameter.
-- Each field keeps the name the page's script already reads.
UPDATE public.pages p SET object_id = chosen.object_id, fields = chosen.fields
FROM (
  SELECT q.id, (r.value ->> 'objectId')::uuid AS object_id,
    coalesce((SELECT jsonb_agg(jsonb_build_object('key', f.value, 'name', f.key) ORDER BY f.key)
      FROM jsonb_each_text(coalesce(r.value -> 'fields', '{}'::jsonb)) f), '[]'::jsonb) AS fields
  FROM public.pages q, LATERAL (
    SELECT e.value FROM jsonb_array_elements(q.parameters) WITH ORDINALITY e(value, position)
    WHERE e.value ->> 'type' = 'record'
    ORDER BY (e.value -> 'recipient') IS NOT DISTINCT FROM 'true'::jsonb DESC, e.position LIMIT 1) r
) chosen WHERE chosen.id = p.id;
--> statement-breakpoint
UPDATE public.page_versions v SET object_id = chosen.object_id, fields = chosen.fields
FROM (
  SELECT q.workspace_id, q.page_id, q.version, (r.value ->> 'objectId')::uuid AS object_id,
    coalesce((SELECT jsonb_agg(jsonb_build_object('key', f.value, 'name', f.key) ORDER BY f.key)
      FROM jsonb_each_text(coalesce(r.value -> 'fields', '{}'::jsonb)) f), '[]'::jsonb) AS fields
  FROM public.page_versions q, LATERAL (
    SELECT e.value FROM jsonb_array_elements(q.parameters) WITH ORDINALITY e(value, position)
    WHERE e.value ->> 'type' = 'record'
    ORDER BY (e.value -> 'recipient') IS NOT DISTINCT FROM 'true'::jsonb DESC, e.position LIMIT 1) r
) chosen
WHERE chosen.workspace_id = v.workspace_id AND chosen.page_id = v.page_id AND chosen.version = v.version;
--> statement-breakpoint
-- A link's record is the one that filled the parameter its own version keeps. A recipient named
-- beside another record never replaces it: the link would then show someone else's fields.
UPDATE public.page_links l SET record_id = found.record_id
FROM (
  SELECT DISTINCT ON (r.link_id) r.link_id, r.record_id
  FROM public.page_link_records r
  JOIN public.page_links k ON k.id = r.link_id
  JOIN public.page_versions v ON v.workspace_id = k.workspace_id AND v.page_id = k.page_id AND v.version = k.version
  CROSS JOIN LATERAL (
    SELECT e.value ->> 'key' AS key FROM jsonb_array_elements(v.parameters) WITH ORDINALITY e(value, position)
    WHERE e.value ->> 'type' = 'record'
    ORDER BY (e.value -> 'recipient') IS NOT DISTINCT FROM 'true'::jsonb DESC, e.position LIMIT 1) kept
  JOIN public.records c ON c.id = r.record_id
  JOIN public.object_types o ON o.id = c.object_type_id
  WHERE r.parameter = kept.key AND o.universal_id = v.object_id
  ORDER BY r.link_id, r.position
) found WHERE found.link_id = l.id;
--> statement-breakpoint
UPDATE public.page_submissions s SET data = l.data FROM public.page_links l WHERE l.id = s.link_id;
--> statement-breakpoint
-- One open link for each page and record: the newest stays. An expired link, or one with no
-- record on a page that now needs one, would show nothing.
UPDATE public.page_links l SET revoked_at = now(),
  revoked_by = '{"type":"system","id":"pages-live","name":"Retainer"}'::jsonb
FROM (
  SELECT k.id, k.expires_at <= now() AS expired,
    (v.object_id IS NOT NULL AND k.record_id IS NULL) AS unfilled,
    row_number() OVER (PARTITION BY k.page_id, k.record_id ORDER BY k.created_at DESC, k.id DESC) AS place
  FROM public.page_links k
  JOIN public.pages p ON p.id = k.page_id
  LEFT JOIN public.page_versions v ON v.workspace_id = p.workspace_id AND v.page_id = p.id AND v.version = p.version
  WHERE k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now())
  UNION ALL
  SELECT k.id, true, false, 1 FROM public.page_links k
  WHERE k.revoked_at IS NULL AND k.expires_at <= now()
) stale WHERE stale.id = l.id AND (stale.expired OR stale.unfilled OR stale.place > 1);
