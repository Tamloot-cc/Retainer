DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'whatsapp_connections',
    'whatsapp_phone_periods', 'whatsapp_threads', 'whatsapp_messages',
    'whatsapp_windows', 'whatsapp_consent', 'whatsapp_attempts', 'whatsapp_failures'
  ] LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON public.%I TO retainer_app', table_name);
  END LOOP;
END $$;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON public.whatsapp_number_claims TO retainer_app;
--> statement-breakpoint
CREATE FUNCTION public.retainer_whatsapp_unique_person(workspace uuid, phone text) RETURNS uuid
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT min(r.id::text)::uuid FROM public.record_identifiers i
  JOIN public.records r ON r.workspace_id=i.workspace_id AND r.id=i.record_id
  JOIN public.object_types o ON o.workspace_id=r.workspace_id AND o.id=r.object_type_id
  JOIN public.fields f ON f.workspace_id=i.workspace_id AND f.id=i.field_id
  WHERE i.workspace_id=workspace AND i.kind='phone' AND i.value=phone
    AND r.deleted_at IS NULL AND r.merged_into_id IS NULL AND r.private_to_user IS NULL
    AND o.universal_id='7e87d873-8c93-4786-9a0b-95447310c8d3' AND o.status='active'
    AND f.status='active'
  HAVING count(DISTINCT r.id)=1;
$$;
--> statement-breakpoint
CREATE FUNCTION public.retainer_whatsapp_refresh_phone(workspace uuid, number text) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE owner_id uuid;
DECLARE changed_at timestamptz;
BEGIN
  IF number !~ '^\+[1-9][0-9]{5,14}$' THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(21420, hashtext(workspace::text || ':' || number));
  owner_id := public.retainer_whatsapp_unique_person(workspace, number);
  changed_at := clock_timestamp();
  UPDATE public.whatsapp_phone_periods p SET ended=changed_at
    WHERE p.workspace_id=workspace AND p.phone=number AND p.ended IS NULL AND p.person IS DISTINCT FROM owner_id;
  IF owner_id IS NOT NULL THEN
    INSERT INTO public.whatsapp_phone_periods(workspace_id,phone,person,began)
      VALUES(workspace,number,owner_id,changed_at) ON CONFLICT DO NOTHING;
  END IF;
END $$;
--> statement-breakpoint
CREATE FUNCTION public.retainer_whatsapp_track_phone() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE number text;
BEGIN
  IF TG_TABLE_NAME='record_identifiers' THEN
    IF TG_OP='DELETE' AND OLD.kind='phone' THEN
      PERFORM public.retainer_whatsapp_refresh_phone(OLD.workspace_id,OLD.value);
    ELSIF TG_OP='INSERT' AND NEW.kind='phone' THEN
      PERFORM public.retainer_whatsapp_refresh_phone(NEW.workspace_id,NEW.value);
    END IF;
  ELSE
    FOR number IN SELECT DISTINCT i.value FROM public.record_identifiers i
      JOIN public.records r ON r.id=i.record_id AND r.workspace_id=i.workspace_id
      WHERE i.workspace_id=NEW.workspace_id AND i.kind='phone' AND
        CASE TG_TABLE_NAME WHEN 'records' THEN r.id=NEW.id
          WHEN 'fields' THEN i.field_id=NEW.id ELSE r.object_type_id=NEW.id END
      ORDER BY 1
    LOOP
      PERFORM public.retainer_whatsapp_refresh_phone(NEW.workspace_id,number);
    END LOOP;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER whatsapp_identifier_period AFTER INSERT OR DELETE ON public.record_identifiers
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.retainer_whatsapp_track_phone();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER whatsapp_record_period AFTER UPDATE OF deleted_at, merged_into_id, object_type_id, private_to_user ON public.records
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (OLD.deleted_at IS DISTINCT FROM NEW.deleted_at OR OLD.merged_into_id IS DISTINCT FROM NEW.merged_into_id
  OR OLD.object_type_id IS DISTINCT FROM NEW.object_type_id OR OLD.private_to_user IS DISTINCT FROM NEW.private_to_user)
EXECUTE FUNCTION public.retainer_whatsapp_track_phone();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER whatsapp_field_period AFTER UPDATE OF status ON public.fields
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION public.retainer_whatsapp_track_phone();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER whatsapp_type_period AFTER UPDATE OF status ON public.object_types
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION public.retainer_whatsapp_track_phone();
--> statement-breakpoint
INSERT INTO public.whatsapp_phone_periods(workspace_id,phone,person,began)
SELECT q.workspace_id,q.value,q.person,statement_timestamp()
FROM (
  SELECT DISTINCT i.workspace_id,i.value,public.retainer_whatsapp_unique_person(i.workspace_id,i.value) AS person
  FROM public.record_identifiers i WHERE i.kind='phone' AND i.value ~ '^\+[1-9][0-9]{5,14}$'
) q WHERE q.person IS NOT NULL;

--> statement-breakpoint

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
