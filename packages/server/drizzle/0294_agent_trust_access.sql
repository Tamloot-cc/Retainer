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
-- A saved request the checker should try to take live is due work too.
CREATE OR REPLACE FUNCTION public.retainer_jobs_due(after_workspace uuid, batch_limit integer)
RETURNS TABLE(workspace_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT due.workspace_id FROM (
    SELECT j.workspace_id FROM public.jobs j
      JOIN public.job_plans p ON p.workspace_id=j.workspace_id AND p.id=j.plan_id
      LEFT JOIN public.job_runs final_run ON final_run.workspace_id=j.workspace_id AND final_run.id=j.final_run_id
      WHERE j.state IN ('running','waiting','needs_you','stuck')
      AND (p.stop_on_retirement OR (j.final_due_at IS NULL AND j.expires_at<=now())
        OR (j.final_due_at IS NOT NULL AND coalesce(final_run.retry_until,
          j.final_due_at+make_interval(secs => (j.limits->>'runSeconds')::integer + 15))<=now())
        OR (p.status<>'paused' AND j.state<>'stuck' AND least(j.next_run_at,j.timer_at)<=now()
          AND (j.start_at IS NULL OR j.runs_started>0 OR j.start_at<=now())))
    UNION
    SELECT j.workspace_id FROM public.jobs j
      WHERE j.state IN ('running','waiting','needs_you','stuck')
        AND j.runs_started=0 AND j.start_at<=now()-interval '60 minutes'
    UNION
    SELECT r.workspace_id FROM public.job_runs r
      JOIN public.jobs j ON j.workspace_id=r.workspace_id AND j.id=r.job_id
      JOIN public.job_plans p ON p.workspace_id=j.workspace_id AND p.id=j.plan_id
      WHERE p.status<>'paused' AND j.state<>'stuck'
        AND ((r.state='leased' AND r.lease_until<=now()) OR (r.state='retry_due' AND r.available_at<=now()))
    UNION
    SELECT o.workspace_id FROM public.job_trigger_occurrences o
      JOIN public.job_plans p ON p.workspace_id=o.workspace_id AND p.id=o.plan_id
      WHERE p.status<>'paused' AND o.routed_at IS NULL
    UNION
    SELECT t.workspace_id FROM public.job_triggers t
      JOIN public.job_plans p ON p.workspace_id=t.workspace_id AND p.id=t.plan_id
      WHERE p.status='active' AND t.status='enabled' AND t.due_at<=now()
    UNION
    SELECT s.workspace_id FROM public.job_sweeps s
      JOIN public.job_plans p ON p.workspace_id=s.workspace_id AND p.id=s.plan_id
      WHERE p.status='active' AND s.finished_at IS NULL
    UNION
    SELECT v.workspace_id FROM public.job_plan_versions v JOIN public.job_plans p ON p.workspace_id=v.workspace_id AND p.id=v.plan_id
      WHERE v.validation->>'status'='pending' AND v.withdrawn_at IS NULL AND p.status<>'archived'
    UNION
    SELECT p.workspace_id FROM public.job_plans p JOIN public.change_counters c ON c.workspace_id=p.workspace_id
      WHERE p.status IN ('active','paused') AND p.feed_error IS NULL AND p.feed_position<c.position AND EXISTS (
        SELECT 1 FROM public.job_triggers t WHERE t.workspace_id=p.workspace_id AND t.plan_id=p.id
        AND t.status='enabled' AND t.source_kind in ('record_event','inbound_call'))
    UNION
    SELECT p.workspace_id FROM public.job_previews p
      WHERE p.status IN ('queued','running') AND p.available_at<=now()
    UNION
    SELECT a.workspace_id FROM public.automation_requests a
      WHERE a.advance_at<=now() AND a.cancelled_at IS NULL
  ) due JOIN public.workspaces w ON w.id=due.workspace_id AND w.deletion_scheduled_at IS NULL
  ORDER BY coalesce(due.workspace_id<=after_workspace,false),due.workspace_id
  LIMIT least(greatest(batch_limit,1),1000)
$$;
