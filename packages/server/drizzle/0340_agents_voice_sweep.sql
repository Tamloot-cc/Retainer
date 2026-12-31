-- The current function, except that a call of an agent with no event is not due once it ended:
-- it is closed with everything that follows from it, and the sweep has nothing left to do.
CREATE OR REPLACE FUNCTION public.retainer_voice_agents_due(batch_limit integer)
RETURNS TABLE(workspace_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT d.workspace_id FROM (
    SELECT c.workspace_id, c.created_at
    FROM public.customer_conversations c
    LEFT JOIN public.recordings r ON r.workspace_id=c.workspace_id AND r.id=c.id AND r.source='call'
    WHERE (c.status='ringing' AND c.admission_expires_at<=now())
      OR (c.status='open' AND c.deadline+interval '1 minute'<=now())
      OR (c.status='ended' AND c.agent_id IS NOT NULL AND c.preview_by IS NULL AND c.event_id IS NULL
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
