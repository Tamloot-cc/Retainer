GRANT SELECT, INSERT, UPDATE ON public.recording_notes_days TO retainer_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.retainer_recordings_due(batch_limit integer)
  RETURNS TABLE(workspace_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT pending.workspace_id FROM (
      SELECT r.workspace_id FROM public.recordings r
        WHERE (r.status IN ('open','sealed','joined') OR (r.status='done' AND (r.transcript='pending' OR r.notes_status='pending')))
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
CREATE OR REPLACE FUNCTION public.retainer_recordings_overdue() RETURNS integer
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT coalesce(floor(extract(epoch FROM now()-min(r.due_at)))::integer, 0)
    FROM public.recordings r
    JOIN public.workspaces w ON w.id=r.workspace_id AND w.deletion_scheduled_at IS NULL
    WHERE (r.status IN ('open','sealed','joined') OR (r.status='done' AND (r.transcript='pending' OR r.notes_status='pending')))
      AND r.due_at<=now()
      AND (r.lease_until IS NULL OR r.lease_until<=now())
  $$;
--> statement-breakpoint
-- Exclude a recorder and current workspace members from guest creation, without exposing their addresses.
CREATE FUNCTION public.retainer_notes_excluded_guest(workspace uuid, recording uuid, guest_email text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE WHEN workspace IS DISTINCT FROM nullif(current_setting('app.workspace_id',true),'')::uuid
    THEN true ELSE EXISTS (
      SELECT 1 FROM public.recordings r
      JOIN public.workspaces w ON w.id=r.workspace_id
      JOIN public.users u ON lower(u.email)=lower(guest_email)
      LEFT JOIN public.organization_members om ON om.organization_id=w.organization_id AND om.user_id=u.id
      LEFT JOIN public.workspace_members wm ON wm.workspace_id=w.id AND wm.user_id=u.id
      WHERE r.workspace_id=workspace AND r.id=recording
        AND (u.id=r.recorded_by OR u.id::text=r.owner OR om.role IN ('owner','admin') OR wm.user_id IS NOT NULL)
    ) OR EXISTS (
      SELECT 1 FROM public.recordings r
      JOIN public.calendar_meetings m ON m.workspace_id=r.workspace_id AND m.record_id=r.calendar_entry
      JOIN public.calendar_copies c ON c.workspace_id=m.workspace_id AND c.meeting_key=m.key AND c.state='live'
      CROSS JOIN LATERAL jsonb_array_elements(c.details->'entry'->'participants') guest
      WHERE r.workspace_id=workspace AND r.id=recording
        AND lower(guest->>'email')=lower(guest_email) AND guest->>'resource'='true'
    ) END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_notes_excluded_guest(uuid,uuid,text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_notes_excluded_guest(uuid,uuid,text) TO retainer_app;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.retainer_erase_event_recording() RETURNS trigger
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
    UPDATE public.recordings SET notes_status='off',notes_answer=NULL,lease_until=NULL,updated_at=clock_timestamp()
      WHERE workspace_id=NEW.workspace_id AND event_id=NEW.id AND notes_status='pending';
    RETURN NULL;
  END $$;
