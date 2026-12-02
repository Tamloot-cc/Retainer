-- Provider transcript copies still owed a delete when a workspace is removed
-- for good (recording spec §11). The removal copies them out of the cascade's
-- reach; the transcription worker deletes them. The table has no policies:
-- only these functions read or write it.

-- Called by the removal, just before the workspace's delete, in the same
-- transaction: a removal that rolls back keeps nothing here.
CREATE FUNCTION public.retainer_preserve_transcript_deletions(p_workspace uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  -- First lock every attempt that may be owed, with or without a provider
  -- reference yet: a delivery noting a request ID holds that lock, and the
  -- insert below, a new statement, then reads what it saved.
  SELECT 1 FROM public.transcription_attempts a
  WHERE a.workspace_id=p_workspace
    AND (a.delete_due_at IS NOT NULL OR a.state IN ('sending','sent','unknown'))
  FOR UPDATE;
  -- Owed: a delete already due, or a job still at the provider. It is
  -- deleted again a day after the job (as Transcription.deleteDue does) and
  -- no sooner than a day after the removal, so a job still running when the
  -- first delete finds nothing is deleted once it finishes.
  INSERT INTO public.transcript_deletions (attempt_id,workspace_id,recording_id,provider_id,final_after)
  SELECT a.id, a.workspace_id, a.recording_id, coalesce(a.provider_id,a.request_id),
    greatest(coalesce(a.finished_at,a.sent_at,a.created_at), clock_timestamp())
      +interval '24 hours 1 minute'
  FROM public.transcription_attempts a
  WHERE a.workspace_id=p_workspace
    AND EXISTS (SELECT 1 FROM public.workspaces w
      WHERE w.id=p_workspace AND w.deletion_scheduled_at IS NOT NULL)
    AND coalesce(a.provider_id,a.request_id) IS NOT NULL
    AND (a.delete_due_at IS NOT NULL OR a.state IN ('sending','sent','unknown'))
  ON CONFLICT (attempt_id) DO NOTHING
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_preserve_transcript_deletions(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_preserve_transcript_deletions(uuid) TO retainer_control;
--> statement-breakpoint

-- The worker's discovery role (retainer_executor) claims and finishes these
-- deletes; the API's role cannot, so no workspace's connection reaches
-- another's provider references.

-- Leases the next due delete for five minutes. `tries`, counted
-- by each claim, is the claim's fence: only the worker holding it may finish
-- the delete.
CREATE FUNCTION public.retainer_claim_transcript_deletions()
RETURNS TABLE(attempt_id uuid, workspace_id uuid, recording_id uuid, provider_id text, tries integer)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  UPDATE public.transcript_deletions d
  SET lease_until=clock_timestamp()+interval '5 minutes', tries=d.tries+1
  WHERE d.attempt_id=(
    SELECT attempt_id FROM public.transcript_deletions
    WHERE due_at<=clock_timestamp() AND (lease_until IS NULL OR lease_until<=clock_timestamp())
    ORDER BY due_at LIMIT 1
    FOR UPDATE SKIP LOCKED
  )
  RETURNING d.attempt_id, d.workspace_id, d.recording_id, d.provider_id, d.tries
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_claim_transcript_deletions() FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_claim_transcript_deletions() TO retainer_executor;
--> statement-breakpoint

-- Records a claimed delete's outcome. Deleted after `final_after`: done for
-- good. Deleted before it: once more then. Failed: tried again, backing off
-- to an hour.
CREATE FUNCTION public.retainer_finish_transcript_deletion(p_attempt uuid, p_tries integer, p_deleted boolean)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  pending public.transcript_deletions;
BEGIN
  SELECT * INTO pending FROM public.transcript_deletions
  WHERE attempt_id=p_attempt AND tries=p_tries AND lease_until>clock_timestamp() FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_deleted AND clock_timestamp()>=pending.final_after THEN
    DELETE FROM public.transcript_deletions WHERE attempt_id=p_attempt;
  ELSIF p_deleted THEN
    UPDATE public.transcript_deletions SET due_at=pending.final_after, lease_until=NULL
    WHERE attempt_id=p_attempt;
  ELSE
    UPDATE public.transcript_deletions
    -- The same backoff as file_deletions (worker/files.ts).
    SET due_at=clock_timestamp()+least(3600, 30*2^least(pending.tries,7))*interval '1 second', lease_until=NULL
    WHERE attempt_id=p_attempt;
  END IF;
  RETURN true;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_finish_transcript_deletion(uuid,integer,boolean) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_finish_transcript_deletion(uuid,integer,boolean) TO retainer_executor;
--> statement-breakpoint

-- A delivery for a workspace whose deletion is scheduled resumes nothing
-- (§6.2), but its request ID may be the only reference to a provider copy
-- whose start answer was lost. This saves just that, so the removal can
-- keep it for a delete. It holds the attempt's row lock until it commits,
-- which the removal's preserve waits for.
CREATE FUNCTION public.retainer_note_transcription_request(attempt uuid, request text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  UPDATE public.transcription_attempts a SET request_id=coalesce(a.request_id,request)
  FROM public.workspaces w
  WHERE a.id=attempt AND w.id=a.workspace_id AND w.deletion_scheduled_at IS NOT NULL
    AND length(request) BETWEEN 1 AND 200
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.retainer_note_transcription_request(uuid,text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.retainer_note_transcription_request(uuid,text) TO retainer_app;
