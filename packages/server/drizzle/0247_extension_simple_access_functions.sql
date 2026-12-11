CREATE OR REPLACE FUNCTION retainer_lookup_extension_key(hashed text)
RETURNS TABLE(credential_id uuid,workspace_id uuid,installation_id uuid,registration_id uuid,generation integer,actor_type text,scopes jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT c.id,c.workspace_id,c.installation_id,i.registration_id,i.grant_generation,i.granted_actor,
    (SELECT jsonb_agg(scope) FROM jsonb_array_elements_text(c.scopes) scope WHERE i.granted_scopes ? scope)
  FROM public.extension_credentials c JOIN public.extension_installations i
    ON i.workspace_id=c.workspace_id AND i.id=c.installation_id
  JOIN public.workspaces w ON w.id=c.workspace_id
  WHERE c.kind='key' AND c.key_hash=hashed AND c.revoked_at IS NULL
    AND c.generation=i.grant_generation AND i.state='active' AND w.deletion_scheduled_at IS NULL
    AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(c.scopes) scope WHERE i.granted_scopes ? scope)
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION retainer_oauth_reference(reference uuid)
RETURNS TABLE(kind text,workspace_id uuid,credential_id uuid,installation_id uuid,registration_id uuid,
  generation integer,actor_type text,scopes jsonb,client_id text,subject_id text,active boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT r.kind,r.workspace_id,c.id,c.installation_id,i.registration_id,c.generation,i.granted_actor,
    (SELECT jsonb_agg(scope) FROM jsonb_array_elements_text(c.scopes) scope WHERE i.granted_scopes ? scope),
    CASE WHEN r.kind='cli' THEN 'retainer-cli' ELSE c.client_id END,
    CASE WHEN r.kind='cli' THEN u.id::text ELSE c.subject_id END,
    CASE
      WHEN r.kind='cli' THEN u.id IS NOT NULL AND l.revoked_at IS NULL
      WHEN r.kind='person' THEN w.id IS NOT NULL AND w.deletion_scheduled_at IS NULL
      ELSE c.id IS NOT NULL AND c.revoked_at IS NULL AND NOT c.pending AND c.generation=i.grant_generation
        AND i.state='active' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(c.scopes) scope WHERE i.granted_scopes ? scope)
        AND cl.client_id IS NOT NULL AND cl.disabled IS NOT TRUE AND w.deletion_scheduled_at IS NULL
    END
  FROM public.oauth_grant_references r LEFT JOIN public.workspaces w ON w.id=r.workspace_id
  LEFT JOIN public.extension_credentials c ON c.id=r.credential_id AND c.workspace_id=r.workspace_id AND c.kind='oauth'
  LEFT JOIN public.extension_installations i ON i.id=c.installation_id AND i.workspace_id=c.workspace_id
  LEFT JOIN public.oauth_clients cl ON cl.client_id=c.client_id
  LEFT JOIN public.cli_logins l ON l.id=r.cli_login_id
  LEFT JOIN public.users u ON u.id=l.user_id AND u.disabled_at IS NULL
  WHERE r.id=reference
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.retainer_extension_upgrades_due(batch_limit integer,target_registrations uuid[],target_digests text[])
  RETURNS TABLE(workspace_id uuid, installation_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT i.workspace_id,i.id FROM public.extension_installations i
    JOIN unnest($2,$3) AS t(registration_id,release_digest) ON t.registration_id=i.registration_id
    JOIN public.workspaces w ON w.id=i.workspace_id AND w.deletion_scheduled_at IS NULL
    WHERE (i.state='active' OR (i.state='disabled' AND i.upgrade_setup_failed)) AND i.release_digest<>t.release_digest
      AND i.upgrade_held_digest IS DISTINCT FROM t.release_digest
      AND NOT EXISTS(SELECT 1 FROM public.extension_jobs j WHERE j.workspace_id=i.workspace_id
        AND j.installation_id=i.id AND j.trigger_kind='disconnect' AND j.status IN ('queued','running')
        AND (NOT public.retainer_partial_release_job(j.trigger_kind,j.input) OR public.retainer_partial_release_blocking(j)))
    ORDER BY i.updated_at,i.id LIMIT least(greatest(batch_limit,1),1000)
  $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.retainer_extension_maintenance_due(batch_limit integer,runnable_registrations uuid[],runnable_digests text[])
  RETURNS TABLE(workspace_id uuid, installation_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT i.workspace_id,i.id FROM public.extension_installations i
    JOIN public.workspaces w ON w.id=i.workspace_id
    WHERE ((w.deletion_scheduled_at IS NULL OR i.state='uninstalling') AND (
      (i.state='uninstalling' AND i.cleanup_deadline<=now())
      OR (i.state='uninstalling' AND i.cleanup_deadline>now() AND NOT EXISTS(SELECT 1 FROM public.extension_jobs j
          WHERE j.workspace_id=i.workspace_id AND j.installation_id=i.id AND j.generation=i.generation AND j.trigger_kind='uninstall'))
      OR (i.state='active' AND (i.registration_id,i.release_digest) IN (SELECT * FROM unnest($2,$3))
        AND (NOT EXISTS(SELECT 1 FROM public.extension_schedules s
        WHERE s.workspace_id=i.workspace_id AND s.installation_id=i.id)
        OR EXISTS(SELECT 1 FROM public.extension_schedules s WHERE s.workspace_id=i.workspace_id AND s.installation_id=i.id AND s.next_due_at<=now())))))
      OR (i.workspace_id,i.id) IN (SELECT j.workspace_id,j.installation_id FROM public.extension_jobs j
        WHERE j.status IN ('queued','running') AND j.expires_at<=now()
        AND public.retainer_partial_release_job(j.trigger_kind,j.input)
        AND (j.status='queued' OR j.lease_until<=now()))
    ORDER BY i.updated_at,i.id LIMIT least(greatest(batch_limit,1),1000)
  $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.retainer_extension_jobs_due(batch_limit integer,runnable_registrations uuid[],runnable_digests text[])
RETURNS TABLE(workspace_id uuid,job_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  WITH candidates AS (
    SELECT DISTINCT ON(j.workspace_id,j.installation_id,j.connection_id,j.trigger_kind='tool')
      j.workspace_id,j.id,j.available_at,i.last_claimed_at as installation_claimed,c.last_claimed_at as connection_claimed
    FROM public.extension_jobs j
    JOIN public.extension_installations i ON i.id=j.installation_id AND i.workspace_id=j.workspace_id
    JOIN public.workspaces w ON w.id=j.workspace_id AND (w.deletion_scheduled_at IS NULL OR j.trigger_kind IN ('uninstall','disconnect'))
    LEFT JOIN public.extension_connections c ON c.id=j.connection_id AND c.installation_id=j.installation_id AND c.workspace_id=j.workspace_id
    WHERE (i.registration_id,j.release_digest) IN (SELECT * FROM unnest($2,$3))
      AND j.generation=i.generation AND j.release_digest=i.release_digest
      AND (
        (j.connection_id IS NULL AND (
          (i.state='active' AND j.trigger_kind NOT IN ('install','uninstall','connect','disconnect'))
          OR (i.state IN ('installing','upgrading') AND j.trigger_kind='install')
          OR (i.state='uninstalling' AND i.cleanup_deadline>now() AND j.trigger_kind='uninstall')))
        OR (j.connection_id IS NOT NULL AND j.connection_generation=c.generation AND (
          (i.state='active' AND c.state='active' AND j.trigger_kind NOT IN ('install','uninstall','connect','disconnect'))
          OR (i.state='active' AND c.state='connecting' AND j.trigger_kind='connect')
          OR (c.state='disconnected' AND c.disconnected_at+interval '24 hours'>now() AND j.trigger_kind='disconnect'
            AND NOT public.retainer_partial_release_job(j.trigger_kind,j.input))
          OR (i.state='active' AND w.deletion_scheduled_at IS NULL AND c.state IN ('setup_failed','needs_reconnect')
            AND public.retainer_partial_release_job(j.trigger_kind,j.input) AND j.expires_at>now()
            AND NOT EXISTS(SELECT 1 FROM public.extension_authorizations a WHERE a.workspace_id=j.workspace_id
              AND a.installation_id=j.installation_id AND a.connection_id=j.connection_id
              AND a.consumed_at IS NULL AND a.expires_at>now()))))
      )
      AND ((j.status='queued' AND j.available_at<=now()) OR (j.status='running' AND j.lease_until<=now()))
      AND NOT EXISTS(SELECT 1 FROM public.extension_jobs r WHERE r.workspace_id=j.workspace_id
        AND r.installation_id=j.installation_id AND r.connection_id IS NOT DISTINCT FROM j.connection_id
        AND (r.trigger_kind='tool')=(j.trigger_kind='tool')
        AND r.status='running' AND r.lease_until>now() AND r.id<>j.id)
    ORDER BY j.workspace_id,j.installation_id,j.connection_id,j.trigger_kind='tool',
      CASE WHEN j.status='running' THEN 0 ELSE 1 END,j.available_at,j.id
  ) SELECT c.workspace_id,c.id FROM candidates c
    ORDER BY c.installation_claimed NULLS FIRST,c.connection_claimed NULLS FIRST,c.available_at,c.id
    LIMIT least(greatest(batch_limit,1),1000)
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.retainer_admit_secret_run(p_registration uuid,p_installation uuid,p_generation integer,p_job uuid,p_owner text,p_fence bigint,p_release text,p_function uuid,p_name text,p_writing boolean,p_connection uuid DEFAULT NULL,p_connection_generation integer DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE tenant uuid:=nullif(current_setting('app.workspace_id',true),'')::uuid;
  current_state text; cleanup_live boolean; deleting boolean; job_trigger text; job_input jsonb; job_live boolean;
  connection_state text; connection_cleanup_live boolean; grant_generation integer; requires_credential boolean;
BEGIN
  IF tenant IS NULL THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock_shared(21076::int4,hashtext(tenant::text));
  PERFORM pg_advisory_xact_lock_shared(21061::int4,hashtext(tenant::text||':'||p_registration::text));
  SELECT i.state,i.cleanup_deadline>clock_timestamp(),w.deletion_scheduled_at IS NOT NULL,i.grant_generation
    INTO current_state,cleanup_live,deleting,grant_generation
    FROM public.extension_installations i JOIN public.workspaces w ON w.id=i.workspace_id
    WHERE i.workspace_id=tenant AND i.id=p_installation AND i.registration_id=p_registration
      AND i.generation=p_generation;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT j.trigger_kind,j.input,j.expires_at>clock_timestamp(),j.run_requires_credential
    INTO job_trigger,job_input,job_live,requires_credential FROM public.extension_jobs j
    WHERE j.workspace_id=tenant AND j.id=p_job AND j.installation_id=p_installation AND j.generation=p_generation
      AND j.connection_id IS NOT DISTINCT FROM p_connection AND j.connection_generation IS NOT DISTINCT FROM p_connection_generation
      AND j.release_digest=p_release AND j.status='running' AND j.lease_owner=p_owner
      AND j.fence=p_fence AND j.lease_until>clock_timestamp() AND j.run_until>clock_timestamp()
      AND j.function_id=p_function AND p_name=ANY(j.run_secrets) FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF job_trigger='tool' AND requires_credential
    AND NOT public.retainer_extension_credential_live(tenant,p_installation,grant_generation) THEN RETURN false; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.extension_installations i WHERE i.workspace_id=tenant AND i.id=p_installation AND i.release_digest=p_release) THEN RETURN false; END IF;
  IF job_trigger='configure' THEN
    RETURN NOT p_writing AND p_connection IS NULL AND NOT deleting AND current_state='active';
  END IF;
  IF p_connection IS NOT NULL THEN
    SELECT c.state,c.disconnected_at+interval '24 hours'>clock_timestamp() INTO connection_state,connection_cleanup_live
      FROM public.extension_connections c
      WHERE c.workspace_id=tenant AND c.installation_id=p_installation AND c.id=p_connection AND c.generation=p_connection_generation;
    IF NOT FOUND THEN RETURN false; END IF;
    IF job_trigger='disconnect' THEN
      IF p_writing THEN RETURN false; END IF;
      IF public.retainer_partial_release_job(job_trigger,job_input) THEN
        RETURN NOT deleting AND current_state='active' AND job_live IS TRUE
          AND connection_state IN ('setup_failed','needs_reconnect');
      END IF;
      RETURN connection_state='disconnected' AND connection_cleanup_live IS TRUE
        AND current_state<>'uninstalled' AND (current_state<>'uninstalling' OR cleanup_live IS TRUE);
    END IF;
    IF deleting OR current_state<>'active' THEN RETURN false; END IF;
    RETURN (job_trigger='connect' AND connection_state='connecting')
      OR (job_trigger NOT IN ('install','uninstall','connect','disconnect') AND connection_state='active');
  END IF;
  RETURN (NOT deleting AND job_trigger NOT IN ('install','uninstall','connect','disconnect') AND current_state='active')
    OR (NOT deleting AND job_trigger='install' AND current_state IN ('installing','upgrading'))
    OR (NOT p_writing AND job_trigger='uninstall' AND current_state='uninstalling' AND cleanup_live IS TRUE);
END $$;
--> statement-breakpoint
DROP FUNCTION public.retainer_configure_secret_reference(uuid,text);
--> statement-breakpoint
CREATE FUNCTION public.retainer_set_extension_ai_consent(enabled boolean, actor jsonb, only_if_unset boolean)
RETURNS void LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  UPDATE public.workspaces SET settings=settings||jsonb_build_object('aiConsent',
    jsonb_build_object('enabled',enabled,'at',clock_timestamp(),'by',actor)), updated_at=clock_timestamp()
  WHERE id=nullif(current_setting('app.workspace_id',true),'')::uuid
    AND (NOT only_if_unset OR NOT (settings ? 'aiConsent'))
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_set_extension_ai_consent(boolean,jsonb,boolean) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_set_extension_ai_consent(boolean,jsonb,boolean) TO retainer_app;
