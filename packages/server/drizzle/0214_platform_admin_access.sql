-- The runtime cannot read the grants, sessions or audit history. Only the
-- control service can list current grants and append workspace entry events.
GRANT SELECT ON public.platform_admin_grants TO retainer_control;
CREATE POLICY platform_admin_control_read ON public.platform_admin_grants
  FOR SELECT TO retainer_control USING (true);
GRANT INSERT ON public.platform_admin_audit TO retainer_control;
CREATE POLICY platform_admin_control_entry ON public.platform_admin_audit
  FOR INSERT TO retainer_control WITH CHECK (action = 'enter');
--> statement-breakpoint
CREATE FUNCTION public.retainer_platform_admin_session(p_token text)
  RETURNS TABLE (user_id uuid, session_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT s.user_id, s.id FROM public.sessions s
    JOIN public.users u ON u.id = s.user_id
    WHERE s.token = p_token AND s.expires_at > statement_timestamp() AND u.disabled_at IS NULL
  $$;
REVOKE ALL ON FUNCTION public.retainer_platform_admin_session(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.retainer_platform_admin_session(text) TO retainer_app;
--> statement-breakpoint
CREATE FUNCTION public.retainer_platform_admin_access(
  p_user uuid, p_session uuid, p_grant uuid, p_workspace uuid, p_lock boolean
) RETURNS TABLE (user_name text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF p_lock THEN
    -- The operator's UPDATE conflicts with this lock. Re-evaluate the grant
    -- after waiting and check session and workspace in a fresh statement.
    PERFORM 1 FROM public.platform_admin_grants g
      WHERE g.id = p_grant AND g.user_id = p_user AND g.revoked_at IS NULL FOR SHARE;
    IF NOT FOUND THEN RETURN; END IF;
  END IF;
  RETURN QUERY SELECT u.name
    FROM public.platform_admin_grants g
    JOIN public.users u ON u.id = g.user_id AND u.disabled_at IS NULL
    JOIN public.sessions s ON s.user_id = u.id AND s.id = p_session
    WHERE g.id = p_grant AND g.user_id = p_user AND g.revoked_at IS NULL
      AND s.expires_at > clock_timestamp()
      AND (p_workspace IS NULL OR EXISTS (
        SELECT 1 FROM public.workspaces w
        JOIN public.platform_admin_audit a ON a.workspace_id = w.id
        WHERE w.id = p_workspace AND w.deletion_scheduled_at IS NULL
          AND a.action = 'enter' AND a.grant_id = p_grant AND a.session_id = p_session
      ));
END
$$;
REVOKE ALL ON FUNCTION public.retainer_platform_admin_access(uuid, uuid, uuid, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.retainer_platform_admin_access(uuid, uuid, uuid, uuid, boolean)
  TO retainer_app, retainer_control, retainer_secret_broker;
