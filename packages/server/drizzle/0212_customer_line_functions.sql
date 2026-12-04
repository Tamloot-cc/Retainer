-- Resolve a signed WhatsApp message into RLS scope. A redelivered message
-- stays with the workspace that filed it, whatever the number's assignment
-- now; otherwise only a number the operator marked as a WhatsApp sender
-- receives messages.
CREATE FUNCTION public.retainer_customer_message_workspace(dialed_number text, message_sid text)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  WITH previous AS (
    SELECT m.workspace_id FROM public.customer_messages m
    WHERE m.provider = 'twilio' AND m.provider_message_id = message_sid
  ),
  destination AS (
    SELECT workspace_id FROM previous
    UNION ALL
    SELECT n.workspace_id FROM public.customer_numbers n
    WHERE n.number = dialed_number AND n.provider = 'twilio' AND n.whatsapp
      AND n.unassigned_at IS NULL AND NOT EXISTS (SELECT 1 FROM previous)
  )
  SELECT d.workspace_id FROM destination d
  JOIN public.workspaces w ON w.id = d.workspace_id AND w.deletion_scheduled_at IS NULL
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_customer_message_workspace(text, text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_customer_message_workspace(text, text) TO retainer_app;
--> statement-breakpoint
-- Resolve a public web link into RLS scope.
CREATE FUNCTION public.retainer_customer_link_workspace(link_slug text)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT l.workspace_id FROM public.customer_agent_lines l
  JOIN public.workspaces w ON w.id = l.workspace_id AND w.deletion_scheduled_at IS NULL
  WHERE l.slug = link_slug AND l.detached_at IS NULL
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_customer_link_workspace(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_customer_link_workspace(text) TO retainer_app;
--> statement-breakpoint
-- Maintenance also finds WhatsApp messages to answer or send, and message
-- conversations to close after an hour of quiet.
CREATE OR REPLACE FUNCTION public.retainer_customer_agents_due(batch_limit integer)
RETURNS TABLE(workspace_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT d.workspace_id FROM (
    SELECT c.workspace_id, c.created_at
    FROM public.customer_conversations c
    LEFT JOIN public.recordings r ON r.workspace_id=c.workspace_id AND r.id=c.id AND r.source='call'
    WHERE (c.status='ringing' AND c.admission_expires_at<=now())
      OR (c.status='open' AND c.deadline+interval '1 minute'<=now())
      OR (c.status='ended' AND c.preview_by IS NULL AND c.event_id IS NULL
          AND r.status IN ('failed','discarded'))
      OR (c.status='waiting' AND NOT EXISTS (
          SELECT 1 FROM public.customer_messages m
          WHERE m.workspace_id=c.workspace_id AND m.conversation_id=c.id
            AND (m.status IN ('queued','processing','reply_ready','sending')
              OR m.received_at > now()-interval '1 hour')))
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
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.customer_messages TO retainer_app;
--> statement-breakpoint
-- Admins add and detach web links from the API.
GRANT INSERT, UPDATE ON public.customer_agent_lines TO retainer_app;
--> statement-breakpoint
-- Only the aggregate of WhatsApp replies handed out today, never tenant data.
CREATE FUNCTION public.retainer_customer_deployment_replies()
RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT count(*) FROM public.customer_messages
  WHERE dispatched_at >= date_trunc('day', now(), 'UTC')
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_customer_deployment_replies() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_customer_deployment_replies() TO retainer_app;
