CREATE OR REPLACE FUNCTION retainer_cli_elevation_deadline(subject uuid, login uuid, approval uuid, required_role text)
RETURNS timestamptz
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  target uuid := nullif(current_setting('app.workspace_id', true), '')::uuid;
  deadline timestamptz;
BEGIN
  SELECT a.expires_at INTO deadline
  FROM public.cli_approvals a
  WHERE ((approval IS NULL AND NOT (a.action @> '{"arguments":{"unattended":true}}')) OR a.id = approval) AND a.login_id = login AND a.workspace_id = target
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
--> statement-breakpoint
GRANT SELECT,INSERT,UPDATE ON cli_windows,cli_notices TO retainer_control;
--> statement-breakpoint
CREATE FUNCTION retainer_cli_window(subject uuid,login uuid,workspace uuid)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT a.id FROM public.cli_windows w JOIN public.cli_approvals a ON a.id=w.approval_id
  JOIN public.cli_logins l ON l.id=a.login_id AND l.user_id=subject AND l.revoked_at IS NULL
  WHERE a.login_id=login AND a.workspace_id=workspace AND a.kind='elevation' AND a.status='approved'
    AND a.expires_at>statement_timestamp() AND NOT w.summarized
    AND EXISTS(SELECT 1 FROM public.retainer_cli_access(subject,'retainer-cli',login,workspace) WHERE role IS NOT NULL)
  ORDER BY a.decided_at DESC,a.id LIMIT 1;
$$;
REVOKE ALL ON FUNCTION retainer_cli_window(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION retainer_cli_window(uuid,uuid,uuid) TO retainer_app,retainer_control;
--> statement-breakpoint
-- The caller supplies only notice text. The authenticated window determines the recipient, links and workspace.
CREATE FUNCTION retainer_cli_notice(subject uuid,login uuid,approval uuid,required_role text,kind text,detail text,undo text,urgent boolean,workspace_path text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF approval IS NULL OR public.retainer_cli_elevation_deadline(subject,login,approval,required_role) IS NULL THEN RETURN false; END IF;
  INSERT INTO public.cli_notices(window_id,kind,detail,undo,urgent,workspace_path)
    SELECT w.approval_id,kind,detail,
      CASE WHEN undo LIKE '%retainer %' AND undo NOT LIKE '%--workspace %' THEN undo || ' --workspace ' || current_setting('app.workspace_id') ELSE undo END,urgent,workspace_path FROM public.cli_windows w WHERE w.approval_id=approval AND NOT w.summarized;
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION retainer_cli_notice(uuid,uuid,uuid,text,text,text,text,boolean,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION retainer_cli_notice(uuid,uuid,uuid,text,text,text,text,boolean,text) TO retainer_app;
