-- Custom migration, scaffolded through drizzle-kit generate --custom.
GRANT SELECT, INSERT, DELETE ON public.page_files TO retainer_app;
--> statement-breakpoint
-- A page's files are kept while its draft or any version uses them.
CREATE OR REPLACE FUNCTION public.retainer_file_maintenance_due(storage text,batch_limit integer)
  RETURNS TABLE(workspace_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT pending.workspace_id FROM (
      SELECT d.workspace_id FROM public.file_deletions d WHERE d.storage_id=storage
        AND ((d.status='queued' AND d.available_at<=now()) OR (d.status='running' AND d.lease_until<=now()))
      UNION
      SELECT f.workspace_id FROM public.files f WHERE f.storage_id=storage AND f.state IN ('pending','ready') AND f.expires_at<=now()
        AND NOT EXISTS(SELECT 1 FROM public.file_references ref WHERE ref.file_id=f.id AND ref.workspace_id=f.workspace_id)
        AND NOT EXISTS(SELECT 1 FROM public.page_files used WHERE used.file_id=f.id AND used.workspace_id=f.workspace_id)
    ) pending ORDER BY pending.workspace_id LIMIT least(greatest(batch_limit,1),1000)
  $$;
