-- Custom privilege migration, scaffolded through drizzle-kit generate --custom.
-- "Can act for me" (docs/specs/agent-trust.md 5, 11). Only the control role turns
-- trust on or off. The runtime asks one question of one connection, in its own workspace.
GRANT SELECT, INSERT, DELETE ON public.agent_trust TO retainer_control;
--> statement-breakpoint
GRANT SELECT (user_id, workspace_id, trusted_at), UPDATE (trusted_at) ON public.agent_whatsapp_links TO retainer_control;
--> statement-breakpoint
-- The mailer finds what went live. It reads the rest as the runtime, in that workspace.
GRANT SELECT (id, workspace_id, owner_id, live_at, notified_at) ON public.automation_requests TO retainer_control;
--> statement-breakpoint
-- Answers with the person's current role while the connection is trusted, and nothing
-- otherwise. It holds the switch's row until the caller commits, so turning trust off
-- waits for a decision in flight, or comes first and refuses it.
CREATE FUNCTION public.retainer_agent_trust(kind text, subject uuid, reference text)
RETURNS TABLE(user_name text, client_name text, role text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  target uuid := nullif(current_setting('app.workspace_id', true), '')::uuid;
BEGIN
  IF kind = 'oauth' THEN
    PERFORM 1 FROM public.agent_trust t
    WHERE t.workspace_id = target AND t.user_id = subject AND t.client_id = reference
    FOR SHARE;
    IF NOT FOUND THEN RETURN; END IF;
    RETURN QUERY SELECT a.user_name, a.client_name, a.role
      FROM public.retainer_token_access(subject::text, target::text, reference) AS a
      WHERE a.role IN ('admin', 'editor') AND a.scopes && array['write', 'admin'];
  ELSIF kind = 'cli' THEN
    PERFORM 1 FROM public.cli_logins l
    WHERE l.id = reference::uuid AND l.user_id = subject
      AND l.revoked_at IS NULL AND l.trusted_at IS NOT NULL
    FOR SHARE;
    IF NOT FOUND THEN RETURN; END IF;
    RETURN QUERY SELECT a.user_name, NULL::text, a.role
      FROM public.retainer_cli_access(subject, 'retainer-cli', reference::uuid, target) AS a
      WHERE a.role IN ('admin', 'editor');
  ELSIF kind = 'whatsapp' THEN
    PERFORM 1 FROM public.agent_whatsapp_links l
    WHERE l.id = reference::uuid AND l.user_id = subject AND l.workspace_id = target
      AND l.trusted_at IS NOT NULL
    FOR SHARE;
    IF NOT FOUND THEN RETURN; END IF;
    RETURN QUERY SELECT a.user_name, NULL::text, a.role
      FROM public.retainer_agent_access(subject, target, NULL) AS a
      WHERE a.role IN ('admin', 'editor');
  ELSIF kind = 'chat' THEN
    RETURN QUERY SELECT a.user_name, NULL::text, a.role
      FROM public.retainer_agent_access(subject, target, NULL) AS a
      WHERE a.role IN ('admin', 'editor');
  END IF;
END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_agent_trust(text, uuid, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_agent_trust(text, uuid, text) TO retainer_app;
--> statement-breakpoint
-- Workspaces with a saved request the checker should try to take live.
CREATE FUNCTION public.retainer_automations_due(after_workspace uuid, batch_limit integer)
RETURNS TABLE(workspace_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT due.workspace_id FROM (
    SELECT DISTINCT a.workspace_id FROM public.automation_requests a
      WHERE a.advance_at<=now() AND a.cancelled_at IS NULL
  ) due JOIN public.workspaces w ON w.id=due.workspace_id AND w.deletion_scheduled_at IS NULL
  ORDER BY coalesce(due.workspace_id<=after_workspace,false),due.workspace_id
  LIMIT least(greatest(batch_limit,1),1000)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_automations_due(uuid,integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_automations_due(uuid,integer) TO retainer_executor;
