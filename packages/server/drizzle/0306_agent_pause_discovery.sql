-- A paused agent holds its own plan's work, so it leaves nothing due.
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
        OR (p.status<>'paused' AND j.state<>'stuck' AND NOT EXISTS (SELECT 1 FROM public.voice_agents a WHERE a.workspace_id=p.workspace_id AND a.id=p.agent_id AND a.pause_reason IS NOT NULL)
          AND least(j.next_run_at,j.timer_at)<=now()
          AND (j.start_at IS NULL OR j.runs_started>0 OR j.start_at<=now())))
    UNION
    SELECT j.workspace_id FROM public.jobs j
      WHERE j.state IN ('running','waiting','needs_you','stuck')
        AND j.runs_started=0 AND j.start_at<=now()-interval '60 minutes'
    UNION
    SELECT r.workspace_id FROM public.job_runs r
      JOIN public.jobs j ON j.workspace_id=r.workspace_id AND j.id=r.job_id
      JOIN public.job_plans p ON p.workspace_id=j.workspace_id AND p.id=j.plan_id
      WHERE p.status<>'paused' AND j.state<>'stuck' AND NOT EXISTS (SELECT 1 FROM public.voice_agents a WHERE a.workspace_id=p.workspace_id AND a.id=p.agent_id AND a.pause_reason IS NOT NULL)
        AND ((r.state='leased' AND r.lease_until<=now()) OR (r.state='retry_due' AND r.available_at<=now()))
    UNION
    SELECT o.workspace_id FROM public.job_trigger_occurrences o
      JOIN public.job_plans p ON p.workspace_id=o.workspace_id AND p.id=o.plan_id
      WHERE p.status<>'paused' AND o.routed_at IS NULL AND NOT EXISTS (SELECT 1 FROM public.voice_agents a WHERE a.workspace_id=p.workspace_id AND a.id=p.agent_id AND a.pause_reason IS NOT NULL)
    UNION
    SELECT t.workspace_id FROM public.job_triggers t
      JOIN public.job_plans p ON p.workspace_id=t.workspace_id AND p.id=t.plan_id
      WHERE p.status='active' AND t.status='enabled' AND t.due_at<=now() AND NOT EXISTS (SELECT 1 FROM public.voice_agents a WHERE a.workspace_id=p.workspace_id AND a.id=p.agent_id AND a.pause_reason IS NOT NULL)
    UNION
    SELECT s.workspace_id FROM public.job_sweeps s
      JOIN public.job_plans p ON p.workspace_id=s.workspace_id AND p.id=s.plan_id
      WHERE p.status='active' AND s.finished_at IS NULL AND NOT EXISTS (SELECT 1 FROM public.voice_agents a WHERE a.workspace_id=p.workspace_id AND a.id=p.agent_id AND a.pause_reason IS NOT NULL)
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
  ) due JOIN public.workspaces w ON w.id=due.workspace_id AND w.deletion_scheduled_at IS NULL
  ORDER BY coalesce(due.workspace_id<=after_workspace,false),due.workspace_id
  LIMIT least(greatest(batch_limit,1),1000)
$$;
--> statement-breakpoint
-- A chat of an agent with its own plan closes after ten quiet minutes (lines.ts).
CREATE OR REPLACE FUNCTION public.retainer_voice_agents_due(batch_limit integer)
RETURNS TABLE(workspace_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT d.workspace_id FROM (
    SELECT c.workspace_id, c.created_at
    FROM public.customer_conversations c
    LEFT JOIN public.recordings r ON r.workspace_id=c.workspace_id AND r.id=c.id AND r.source='call'
    WHERE (c.status='ringing' AND c.admission_expires_at<=now())
      OR (c.status='open' AND c.deadline+interval '1 minute'<=now())
      OR (c.status='ended' AND c.preview_by IS NULL AND c.event_id IS NULL
          AND (c.outcome='missed' OR r.status IN ('failed','discarded')))
      OR (c.status='waiting' AND NOT EXISTS (
          SELECT 1 FROM public.customer_messages m
          WHERE m.workspace_id=c.workspace_id AND m.conversation_id=c.id
            AND (m.status IN ('queued','processing','reply_ready','sending')
              OR m.received_at > now()-CASE WHEN EXISTS (SELECT 1 FROM public.job_plans p
                WHERE p.agent_id=c.agent_id AND p.status<>'archived')
                THEN interval '10 minutes' ELSE interval '1 hour' END)))
      OR (c.channel='text' AND c.line_id IS NOT NULL AND c.status IN ('waiting','ringing','open')
          AND NOT EXISTS (
            SELECT 1 FROM public.customer_messages m
            WHERE m.workspace_id=c.workspace_id AND m.conversation_id=c.id
              AND m.received_at > now()-interval '24 hours'))
    UNION ALL
    SELECT m.workspace_id, m.received_at
    FROM public.customer_messages m
    WHERE m.status IN ('queued','reply_ready','sending') AND m.due_at<=now()
  ) d
  JOIN public.workspaces w ON w.id=d.workspace_id AND w.deletion_scheduled_at IS NULL
  GROUP BY d.workspace_id
  ORDER BY min(d.created_at), d.workspace_id
  LIMIT least(greatest(batch_limit,1),1000)
$$;
