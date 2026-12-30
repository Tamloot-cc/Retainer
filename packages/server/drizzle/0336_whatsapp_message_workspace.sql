-- The current function, and one more place that says a message was filed before:
-- agents keep theirs with the chats and not in customer_messages.
CREATE OR REPLACE FUNCTION public.retainer_customer_message_workspace(dialed_number text, message_sid text)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  WITH previous AS (
    SELECT m.workspace_id FROM public.customer_messages m
    WHERE m.provider = 'twilio' AND m.provider_message_id = message_sid
    UNION
    SELECT m.workspace_id FROM public.whatsapp_number_messages m
    WHERE m.direction = 'in' AND m.provider_message_id = message_sid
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
  LIMIT 1
$$;
