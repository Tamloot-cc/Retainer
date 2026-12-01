CREATE FUNCTION retainer_cli_elevation_deadline(subject uuid, login uuid, approval uuid, required_role text)
RETURNS timestamptz
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  target uuid := nullif(current_setting('app.workspace_id', true), '')::uuid;
  deadline timestamptz;
BEGIN
  SELECT a.expires_at INTO deadline
  FROM public.cli_approvals a
  WHERE (approval IS NULL OR a.id = approval) AND a.login_id = login AND a.workspace_id = target
    AND a.kind = 'elevation' AND a.status = 'approved' AND a.expires_at > clock_timestamp()
  ORDER BY a.expires_at DESC, a.id
  LIMIT 1
  FOR SHARE;
  IF deadline IS NULL OR deadline <= clock_timestamp() THEN
    RETURN NULL;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.retainer_cli_access(subject, 'retainer-cli', login, target) AS access
    WHERE access.role = 'admin' OR (required_role = 'editor' AND access.role = 'editor')
  ) THEN
    RETURN deadline;
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION retainer_cli_elevation_deadline(uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION retainer_cli_elevation_deadline(uuid, uuid, uuid, text) TO retainer_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.retainer_cli_elevation(subject uuid, login uuid, approval uuid, required_role text)
RETURNS boolean
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT public.retainer_cli_elevation_deadline(subject, login, approval, required_role) IS NOT NULL;
$$;
