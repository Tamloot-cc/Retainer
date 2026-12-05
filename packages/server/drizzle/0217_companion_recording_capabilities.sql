-- One public client grant per desktop sign-in, pinned to its workspace.
GRANT SELECT, DELETE ON public.oauth_grant_references TO retainer_control;
CREATE POLICY recorder_reference ON public.oauth_grant_references FOR ALL TO retainer_control
  USING (kind='recorder') WITH CHECK (kind='recorder');
--> statement-breakpoint
CREATE FUNCTION public.retainer_recorder_access(subject uuid, workspace uuid, login uuid)
RETURNS TABLE(user_name text, workspace_name text, role text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT u.name,w.name,CASE
    WHEN om.role IN ('owner','admin') THEN 'admin' WHEN om.role='member' THEN wm.role END
  FROM public.oauth_grant_references r
  JOIN public.oauth_consents oc ON oc.reference_id=r.id AND oc.client_id='retainer-companion'
    AND oc.user_id=subject AND 'recorder'=ANY(oc.scopes)
  JOIN public.oauth_clients c ON c.client_id=oc.client_id AND c.disabled IS NOT TRUE
  JOIN public.users u ON u.id=subject AND u.disabled_at IS NULL
  JOIN public.workspaces w ON w.id=r.workspace_id AND w.deletion_scheduled_at IS NULL
  LEFT JOIN public.organization_members om ON om.organization_id=w.organization_id AND om.user_id=u.id
  LEFT JOIN public.workspace_members wm ON wm.workspace_id=w.id AND wm.user_id=u.id
  WHERE r.id=login AND r.workspace_id=workspace AND r.kind='recorder'
$$;
REVOKE ALL ON FUNCTION public.retainer_recorder_access(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.retainer_recorder_access(uuid,uuid,uuid) TO retainer_app,retainer_control;
--> statement-breakpoint
CREATE FUNCTION public.retainer_revoke_recorder(subject uuid, workspace uuid, login uuid)
RETURNS void LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  DELETE FROM public.oauth_grant_references r
  WHERE r.id=login AND r.workspace_id=workspace AND r.kind='recorder'
    AND EXISTS (SELECT 1 FROM public.oauth_consents c WHERE c.reference_id=r.id
      AND c.client_id='retainer-companion' AND c.user_id=subject)
$$;
REVOKE ALL ON FUNCTION public.retainer_revoke_recorder(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.retainer_revoke_recorder(uuid,uuid,uuid) TO retainer_app;
--> statement-breakpoint
-- The signed webhook cannot use a caller-supplied workspace or recording ID.
-- Resolve and wake only the open row associated with the authenticated upload.
CREATE FUNCTION public.retainer_wake_recall(upload uuid)
RETURNS void LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  UPDATE public.recordings r SET due_at=clock_timestamp(),recall_wake=recall_wake+1
  WHERE r.intake='recall' AND r.provider_ref->>'uploadId'=upload::text AND r.status='open'
    AND EXISTS (SELECT 1 FROM public.workspaces w WHERE w.id=r.workspace_id
      AND w.deletion_scheduled_at IS NULL);
  UPDATE public.recall_deletions SET due_at=clock_timestamp() WHERE upload_id=upload
    AND due_at>clock_timestamp()
$$;
REVOKE ALL ON FUNCTION public.retainer_wake_recall(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.retainer_wake_recall(uuid) TO retainer_app;
--> statement-breakpoint
GRANT SELECT, UPDATE, DELETE ON public.recall_deletions TO retainer_executor;
CREATE POLICY recall_deletions_executor ON public.recall_deletions TO retainer_executor USING (true) WITH CHECK (true);
--> statement-breakpoint
CREATE FUNCTION public.retainer_preserve_recall_deletion() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE upload jsonb;
BEGIN
  IF TG_OP='DELETE' THEN upload := OLD.provider_ref;
  ELSE upload := NEW.provider_ref;
  END IF;
  IF upload->>'uploadId' IS NOT NULL THEN
    INSERT INTO public.recall_deletions(upload_id,region)
    VALUES ((upload->>'uploadId')::uuid,upload->>'region') ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.retainer_preserve_recall_deletion() FROM PUBLIC;
CREATE TRIGGER recordings_recall_cleanup AFTER UPDATE OF status ON public.recordings
  FOR EACH ROW WHEN (OLD.status<>NEW.status AND NEW.intake='recall'
    AND (NEW.status IN ('joined','discarded') OR NEW.error='provider_failed'))
  EXECUTE FUNCTION public.retainer_preserve_recall_deletion();
CREATE TRIGGER recordings_recall_preserve AFTER DELETE ON public.recordings
  FOR EACH ROW WHEN (OLD.intake='recall')
  EXECUTE FUNCTION public.retainer_preserve_recall_deletion();
