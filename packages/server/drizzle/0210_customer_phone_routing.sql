-- Resolve a signed call into RLS scope. An earlier delivery wins over any
-- reassignment of the number, and a deleted workspace never receives calls.
CREATE FUNCTION public.retainer_customer_phone_workspace(dialed_number text, call_sid text)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  WITH previous AS (
    SELECT c.workspace_id FROM public.customer_conversations c
    WHERE c.provider_call_sid = call_sid
  ),
  destination AS (
    SELECT workspace_id FROM previous
    UNION ALL
    SELECT n.workspace_id FROM public.customer_numbers n
    WHERE n.number = dialed_number AND n.provider = 'twilio'
      AND n.unassigned_at IS NULL AND NOT EXISTS (SELECT 1 FROM previous)
  )
  SELECT d.workspace_id FROM destination d
  JOIN public.workspaces w ON w.id = d.workspace_id AND w.deletion_scheduled_at IS NULL
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_customer_phone_workspace(text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_customer_phone_workspace(text, text) TO retainer_app;
--> statement-breakpoint
-- Only the aggregate reserved by public phone calls, never tenant data.
CREATE FUNCTION public.retainer_customer_phone_seconds()
RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT coalesce(ceil(sum(greatest(0, extract(epoch FROM (
    CASE WHEN ended_at IS NOT NULL THEN ended_at
         WHEN status = 'ringing' AND admission_expires_at <= now() THEN created_at
         ELSE deadline END - greatest(created_at, date_trunc('day', now(), 'UTC'))
  ))))), 0)::bigint
  FROM public.customer_conversations
  WHERE provider_call_sid IS NOT NULL
    AND created_at >= date_trunc('day', now(), 'UTC') - interval '1 day'
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_customer_phone_seconds() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_customer_phone_seconds() TO retainer_app;
