-- Calls an agent places count toward the deployment's daily minutes from the
-- moment they are admitted, before Twilio has given them a call SID.
CREATE OR REPLACE FUNCTION public.retainer_customer_phone_seconds()
RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT coalesce(ceil(sum(greatest(0, extract(epoch FROM (
    CASE WHEN ended_at IS NOT NULL THEN ended_at
         WHEN status = 'ringing' AND admission_expires_at <= now() THEN created_at
         ELSE deadline END - greatest(created_at, date_trunc('day', now(), 'UTC'))
  ))))), 0)::bigint
  FROM public.customer_conversations
  WHERE (provider_call_sid IS NOT NULL OR direction = 'outbound')
    AND created_at >= date_trunc('day', now(), 'UTC') - interval '1 day'
$$;
