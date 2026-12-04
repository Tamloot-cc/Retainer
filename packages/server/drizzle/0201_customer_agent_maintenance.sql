-- Runtime maintenance discovers workspaces, then uses normal workspace RLS.
CREATE FUNCTION public.retainer_customer_agents_due(batch_limit integer)
RETURNS TABLE(workspace_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT c.workspace_id
  FROM public.customer_conversations c
  JOIN public.workspaces w ON w.id=c.workspace_id AND w.deletion_scheduled_at IS NULL
  LEFT JOIN public.recordings r ON r.workspace_id=c.workspace_id AND r.id=c.id AND r.source='call'
  WHERE (c.status='ringing' AND c.admission_expires_at<=now())
    OR (c.status='open' AND c.deadline+interval '1 minute'<=now())
    OR (c.status='ended' AND c.preview_by IS NULL AND c.event_id IS NULL
        AND r.status IN ('failed','discarded'))
  GROUP BY c.workspace_id
  ORDER BY min(c.created_at), c.workspace_id
  LIMIT least(greatest(batch_limit,1),1000)
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_customer_agents_due(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_customer_agents_due(integer) TO retainer_app;
