GRANT SELECT, INSERT, UPDATE, DELETE ON public.saved_item_undos TO retainer_app;
--> statement-breakpoint
-- Moves the end of the window that allowed a decision (agent-trust spec 8). Runs
-- after that decision commits, so it can wait for others that still use the window.
CREATE FUNCTION retainer_cli_window_used(login uuid, approval uuid)
RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  UPDATE public.cli_approvals SET expires_at = least(ends_at, clock_timestamp() + interval '60 minutes')
  WHERE id = (
    SELECT a.id FROM public.cli_approvals a
    WHERE (approval IS NULL OR a.id = approval) AND a.login_id = login
      AND a.workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
      AND a.kind = 'elevation' AND a.status = 'approved' AND a.ends_at IS NOT NULL
      AND a.expires_at > clock_timestamp()
      AND a.expires_at < least(a.ends_at, clock_timestamp() + interval '59 minutes')
    ORDER BY a.expires_at DESC, a.id
    LIMIT 1
    FOR UPDATE);
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION retainer_cli_window_used(uuid, uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION retainer_cli_window_used(uuid, uuid) TO retainer_app;
