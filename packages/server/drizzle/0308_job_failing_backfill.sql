-- Custom data migration, scaffolded through drizzle-kit generate --custom.
-- An error is a flag on a live job, no longer the state `stuck`. A stuck job
-- goes back to waiting with its error and tries again now. A live job whose last
-- run failed once already kept the code; it gets the time too.
UPDATE "jobs" j SET
  "failing_since" = coalesce((SELECT max(r."finished_at") FROM "job_runs" r
    WHERE r."workspace_id" = j."workspace_id" AND r."job_id" = j."id" AND r."state" = 'failed'), now()),
  "state_reason" = coalesce(j."state_reason", 'run_failed'),
  "next_run_at" = CASE WHEN j."state" = 'stuck' THEN now() ELSE j."next_run_at" END,
  "retry_after" = CASE WHEN j."state" = 'stuck' THEN NULL ELSE j."retry_after" END,
  "state" = CASE WHEN j."state" = 'stuck' THEN 'waiting' ELSE j."state" END
WHERE j."ended_at" IS NULL AND (j."state" = 'stuck' OR j."state_reason" IS NOT NULL);
--> statement-breakpoint
-- The two functions below are the current ones without the state.
CREATE OR REPLACE FUNCTION public.retainer_jobs_due(after_workspace uuid, batch_limit integer)
RETURNS TABLE(workspace_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT due.workspace_id FROM (
    SELECT j.workspace_id FROM public.jobs j
      JOIN public.job_plans p ON p.workspace_id=j.workspace_id AND p.id=j.plan_id
      LEFT JOIN public.job_runs final_run ON final_run.workspace_id=j.workspace_id AND final_run.id=j.final_run_id
      WHERE j.state IN ('running','waiting','needs_you')
      AND (p.stop_on_retirement OR (j.final_due_at IS NULL AND j.expires_at<=now())
        OR (j.final_due_at IS NOT NULL AND coalesce(final_run.retry_until,
          j.final_due_at+make_interval(secs => (j.limits->>'runSeconds')::integer + 15))<=now())
        OR (p.status<>'paused' AND least(j.next_run_at,j.timer_at)<=now()
          AND (j.start_at IS NULL OR j.runs_started>0 OR j.start_at<=now())
          AND NOT EXISTS (SELECT 1 FROM public.voice_agents a WHERE a.workspace_id=p.workspace_id AND a.id=p.agent_id AND a.pause_reason IS NOT NULL)))
    UNION
    SELECT j.workspace_id FROM public.jobs j
      WHERE j.state IN ('running','waiting','needs_you')
        AND j.runs_started=0 AND j.start_at<=now()-interval '60 minutes'
    UNION
    SELECT r.workspace_id FROM public.job_runs r
      JOIN public.jobs j ON j.workspace_id=r.workspace_id AND j.id=r.job_id
      JOIN public.job_plans p ON p.workspace_id=j.workspace_id AND p.id=j.plan_id
      WHERE p.status<>'paused' AND NOT EXISTS (SELECT 1 FROM public.voice_agents a WHERE a.workspace_id=p.workspace_id AND a.id=p.agent_id AND a.pause_reason IS NOT NULL)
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
CREATE OR REPLACE FUNCTION public.retainer_purge_job_plan_traces(target_workspace uuid, target_plan uuid)
RETURNS integer LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  WITH eligible AS (
    SELECT p.id,p.workspace_id FROM public.job_plans p
    WHERE target_workspace=nullif(current_setting('app.workspace_id',true),'')::uuid
      AND p.workspace_id=target_workspace AND p.id=target_plan
      AND (p.status='archived' OR NOT EXISTS (
        SELECT 1 FROM public.job_plan_versions v WHERE v.workspace_id=p.workspace_id
          AND v.plan_id=p.id AND v.approved_at IS NOT NULL))
      AND NOT EXISTS (SELECT 1 FROM public.jobs j WHERE j.workspace_id=p.workspace_id
        AND j.plan_id=p.id AND j.state IN ('running','waiting','needs_you'))
  ), plan_jobs AS (
    SELECT j.workspace_id,j.id FROM public.jobs j JOIN eligible p
      ON j.workspace_id=p.workspace_id AND j.plan_id=p.id
  ), owners AS (
    SELECT 'job' AS kind,r.id FROM public.job_runs r JOIN plan_jobs j
      ON r.workspace_id=j.workspace_id AND r.job_id=j.id
    UNION
    SELECT 'extension',a.extension_job_id FROM public.job_actions a JOIN plan_jobs j
      ON a.workspace_id=j.workspace_id AND a.job_id=j.id
    WHERE a.extension_job_id IS NOT NULL
  ), removed AS (
    DELETE FROM public.model_calls c USING owners o
    WHERE c.workspace_id=target_workspace AND c.owner_kind=o.kind AND c.owner_id=o.id
    RETURNING 1
  )
  SELECT count(*)::integer FROM removed
$$;
