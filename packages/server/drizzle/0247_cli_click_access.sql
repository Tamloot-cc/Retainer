GRANT SELECT, INSERT, UPDATE ON cli_mail TO retainer_control;
--> statement-breakpoint
-- Redeem only the named, browser-approved domain action inside its write transaction.
CREATE FUNCTION retainer_cli_redeem(subject uuid, login uuid, approval uuid, operation text, resource uuid, required_role text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  workspace uuid := nullif(current_setting('app.workspace_id', true), '')::uuid;
BEGIN
  PERFORM l.id FROM public.cli_logins l WHERE l.id=login AND l.user_id=subject AND l.revoked_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM a.id FROM public.cli_approvals a WHERE a.id=approval AND a.login_id=login AND a.workspace_id=workspace FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.cli_approvals a SET status='used' WHERE a.id=approval AND a.kind='action'
    AND a.status='approved' AND a.expires_at>clock_timestamp()
    AND a.action->>'operation'=operation AND a.action->'arguments'->>'id'=resource::text
    AND EXISTS (SELECT 1 FROM public.retainer_cli_access(subject,'retainer-cli',login,workspace)
      WHERE role='admin' OR (role='editor' AND required_role='editor'));
  RETURN FOUND;
END
$$;
REVOKE ALL ON FUNCTION retainer_cli_redeem(uuid,uuid,uuid,text,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION retainer_cli_redeem(uuid,uuid,uuid,text,uuid,text) TO retainer_app;
