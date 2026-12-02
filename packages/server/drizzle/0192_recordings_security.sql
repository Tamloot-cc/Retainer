-- Recordings (docs/specs/recording.md §4, §11).
GRANT SELECT, INSERT, UPDATE, DELETE ON recordings, recording_parts, transcription_attempts, recording_settings TO retainer_app;
--> statement-breakpoint
-- Audio and parts are not `files` rows, so they get the trigger `files` has:
-- a cascade (deleting a workspace) leaves an opaque deletion obligation for
-- every stored object. Trigger-only; no role may invoke it directly.
CREATE FUNCTION public.retainer_queue_recording_erasure() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  BEGIN
    IF TG_TABLE_NAME='recording_parts' THEN
      INSERT INTO public.file_deletions(workspace_id,storage_id,object_key)
        VALUES(OLD.workspace_id,OLD.storage_id,OLD.object_key)
        ON CONFLICT(object_key) DO NOTHING;
    ELSIF OLD.audio_key IS NOT NULL THEN
      INSERT INTO public.file_deletions(workspace_id,storage_id,object_key)
        VALUES(OLD.workspace_id,OLD.storage_id,OLD.audio_key)
        ON CONFLICT(object_key) DO NOTHING;
    END IF;
    RETURN OLD;
  END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_queue_recording_erasure() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER recording_parts_preserve_erasure BEFORE DELETE ON public.recording_parts
  FOR EACH ROW EXECUTE FUNCTION public.retainer_queue_recording_erasure();
--> statement-breakpoint
CREATE TRIGGER recordings_preserve_erasure BEFORE DELETE ON public.recordings
  FOR EACH ROW EXECUTE FUNCTION public.retainer_queue_recording_erasure();
--> statement-breakpoint
-- Deleting an event erases its recording's audio in the same transaction
-- (§11), whichever path deleted it: the event, its type, a move. The
-- transcript stays stored like every event body; the audio cannot come back.
CREATE FUNCTION public.retainer_erase_event_recording() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  DECLARE
    found record;
  BEGIN
    FOR found IN SELECT r.id,r.storage_id,r.audio_key FROM public.recordings r
        WHERE r.workspace_id=NEW.workspace_id AND r.event_id=NEW.id AND r.audio_key IS NOT NULL
        FOR UPDATE LOOP
      UPDATE public.recordings SET audio_key=NULL,audio_erased_at=clock_timestamp() WHERE id=found.id;
      INSERT INTO public.file_deletions(workspace_id,storage_id,object_key)
        VALUES(NEW.workspace_id,found.storage_id,found.audio_key)
        ON CONFLICT(object_key) DO NOTHING;
    END LOOP;
    RETURN NULL;
  END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_erase_event_recording() FROM PUBLIC;
--> statement-breakpoint
CREATE TRIGGER records_erase_recording AFTER UPDATE OF deleted_at ON public.records
  FOR EACH ROW WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
  EXECUTE FUNCTION public.retainer_erase_event_recording();
--> statement-breakpoint
-- Workers find due recordings without seeing any (§4.2): workspace IDs only.
-- A recording is due when its next job is (`due_at`), when its audio is past
-- the workspace's Keep audio setting, or when a provider's copy of a
-- transcript is still to be deleted.
CREATE FUNCTION public.retainer_recordings_due(batch_limit integer)
  RETURNS TABLE(workspace_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT pending.workspace_id FROM (
      SELECT r.workspace_id FROM public.recordings r
        WHERE (r.status IN ('open','sealed','joined') OR (r.status='done' AND r.transcript='pending'))
          AND r.due_at<=now()
          AND (r.lease_until IS NULL OR r.lease_until<=now())
      UNION
      SELECT r.workspace_id FROM public.recordings r
        JOIN public.recording_settings s ON s.workspace_id=r.workspace_id AND s.keep_audio_days IS NOT NULL
        WHERE r.audio_key IS NOT NULL AND r.status IN ('done','failed')
          AND r.started_at+s.keep_audio_days*interval '1 day'<=now()
      UNION
      SELECT a.workspace_id FROM public.transcription_attempts a WHERE a.delete_due_at<=now()
    ) pending JOIN public.workspaces w ON w.id=pending.workspace_id AND w.deletion_scheduled_at IS NULL
    ORDER BY pending.workspace_id LIMIT least(greatest(batch_limit,1),1000)
  $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_recordings_due(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_recordings_due(integer) TO retainer_executor;
--> statement-breakpoint
-- A speech provider's delivery arrives with no workspace (§4.2). It names
-- the attempt Retainer gave the provider; this resolves it to the recording
-- and its workspace, and returns nothing else.
CREATE FUNCTION public.retainer_transcription_attempt(attempt uuid)
  RETURNS TABLE(workspace_id uuid, recording_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT a.workspace_id,a.recording_id FROM public.transcription_attempts a
      JOIN public.workspaces w ON w.id=a.workspace_id AND w.deletion_scheduled_at IS NULL
      WHERE a.id=attempt
  $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_transcription_attempt(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_transcription_attempt(uuid) TO retainer_app;
--> statement-breakpoint
-- Whether a recording's owner can still write in its workspace (§7): a
-- person with the editor or admin role (or an organization owner or admin),
-- or, in key mode, `key:<actor id>` with a live key that may write.
CREATE FUNCTION public.retainer_recording_writer(workspace uuid, who text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  -- Only for the workspace the caller's transaction is scoped to.
  SELECT workspace=nullif(current_setting('app.workspace_id',true),'')::uuid AND CASE
    WHEN who LIKE 'key:%' THEN EXISTS(SELECT 1 FROM public.api_keys k
      WHERE k.workspace_id=workspace AND k.revoked_at IS NULL
        AND ('write'=ANY(k.scopes) OR 'admin'=ANY(k.scopes))
        AND k.actor->>'type'='user' AND k.actor->>'id'=substr(who,5))
    ELSE EXISTS(SELECT 1 FROM public.workspaces w
      JOIN public.organization_members om ON om.organization_id=w.organization_id
      JOIN public.users u ON u.id=om.user_id AND u.disabled_at IS NULL
      LEFT JOIN public.workspace_members wm ON wm.workspace_id=w.id AND wm.user_id=om.user_id
      WHERE w.id=workspace AND w.deletion_scheduled_at IS NULL AND om.user_id::text=who
        AND (om.role IN ('owner','admin') OR wm.role IN ('editor','admin')))
  END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_recording_writer(uuid,text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_recording_writer(uuid,text) TO retainer_app;
--> statement-breakpoint
-- The hosted service may cap transcription hours a month per organization
-- (§6.2, `organizations.limits.transcriptionHoursPerMonth`); null is no cap.
-- Returns the cap and this month's use across the organization's
-- workspaces, and nothing else about them.
CREATE FUNCTION public.retainer_transcription_allowance(workspace uuid)
  RETURNS TABLE(cap_seconds bigint, used_seconds bigint) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  DECLARE org uuid;
  BEGIN
    -- Only for the workspace the caller's transaction is scoped to.
    IF workspace IS DISTINCT FROM nullif(current_setting('app.workspace_id',true),'')::uuid THEN
      RETURN;
    END IF;
    SELECT w.organization_id INTO org FROM public.workspaces w WHERE w.id=workspace;
    -- Admissions in one organization wait for each other until commit, so two
    -- workers cannot both take the last hour.
    PERFORM pg_advisory_xact_lock(hashtextextended('retainer:transcription:'||coalesce(org::text,workspace::text),0));
    RETURN QUERY SELECT (o.limits->>'transcriptionHoursPerMonth')::bigint*3600,
      -- What reached the provider, or is about to: an attempt being sent, or
      -- one that was sent. A clearly refused attempt was never sent.
      (SELECT coalesce(sum(a.audio_seconds),0)::bigint FROM public.transcription_attempts a
        JOIN public.workspaces aw ON aw.id=a.workspace_id
        WHERE (aw.organization_id=org OR aw.id=workspace)
          AND (a.state='sending' OR a.sent_at IS NOT NULL)
          AND a.created_at>=date_trunc('month',now()))
    FROM public.workspaces w LEFT JOIN public.organizations o ON o.id=w.organization_id
    WHERE w.id=workspace;
  END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_transcription_allowance(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_transcription_allowance(uuid) TO retainer_app;
