-- The control role can preserve pending provider cleanup without reading
-- tenant tables. Only the migration role may inspect the retained identities.
CREATE FUNCTION public.retainer_preserve_whatsapp_signup_cleanups(p_workspace uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.workspaces
    WHERE id=p_workspace AND deletion_scheduled_at IS NOT NULL
  ) THEN RETURN; END IF;

  INSERT INTO public.whatsapp_signup_cleanups (attempt_id,customer,setup_link,phone_id,number_hash)
  SELECT id, customer, setup_link, phone_id,
    -- Equivalent to requestHash(canonicalNumber): an E.164 JSON string in UTF-8.
    encode(sha256(convert_to(to_json(business)::text,'UTF8')),'hex')
  FROM public.whatsapp_connections
  WHERE workspace_id=p_workspace AND installation_id IS NULL AND state<>'disconnected'
  ON CONFLICT (attempt_id) DO NOTHING;

  INSERT INTO public.whatsapp_number_claims (number_hash,workspace_id,connection_id)
  SELECT pending.number_hash, c.workspace_id, c.id
  FROM public.whatsapp_signup_cleanups pending
  JOIN public.whatsapp_connections c ON c.id=pending.attempt_id
  WHERE c.workspace_id=p_workspace AND pending.number_hash IS NOT NULL
  ORDER BY pending.number_hash
  ON CONFLICT DO NOTHING;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_preserve_whatsapp_signup_cleanups(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_preserve_whatsapp_signup_cleanups(uuid) TO retainer_control;
