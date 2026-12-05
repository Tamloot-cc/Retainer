import type { RecordingNotesStatus } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { Button, Markdown, Muted, Notice, Row, Stack } from '../../ui/index.js';
import { CandidateRecord } from '../records/record-actions.js';

export function EventNotes({
  id,
  eventId,
  status,
  canEdit,
}: {
  id: string;
  eventId: string;
  status: RecordingNotesStatus;
  canEdit: boolean;
}) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const workspace = session.workspace.id;
  const notes = useQuery({
    queryKey: [workspace, 'recordings', id, 'notes'],
    queryFn: ({ signal }) => api.recordingNotes(id, signal),
    refetchInterval: (query) => ((query.state.data?.status ?? status) === 'pending' ? 5000 : false),
  });
  const claimsKey = [workspace, 'recording-notes-facts', eventId];
  const claims = useQuery({
    queryKey: claimsKey,
    queryFn: ({ signal }) => api.claims(eventId, { own: false, signal, limit: 100 }),
    enabled: notes.data?.status === 'ready',
  });
  const retract = useMutation({
    mutationFn: (fact: string) => api.retractFact(fact),
    onSuccess: () => client.invalidateQueries({ queryKey: [workspace] }),
  });
  const current = notes.data?.status ?? status;
  useEffect(() => {
    if (status === 'pending' && current === 'ready') {
      void client.invalidateQueries({ queryKey: [workspace] });
    }
  }, [status, current, client, workspace]);
  if (current === 'off') return null;
  const facts =
    claims.data?.facts.filter(
      (fact) =>
        fact.writtenBy.id === 'recording-notes' && (!fact.status || fact.status === 'current'),
    ) ?? [];
  const people = notes.data?.people ?? [];
  return (
    <Stack>
      <h3 className="font-medium">AI notes</h3>
      {notes.error ? (
        <Notice error>
          Could not load the notes.{' '}
          <Button size="small" onClick={() => void notes.refetch()}>
            Try again
          </Button>
        </Notice>
      ) : null}
      <div role="status" className={current === 'ready' ? 'sr-only' : undefined}>
        {current === 'pending' ? <Muted>Writing the notes</Muted> : null}
        {current === 'failed' ? (
          <Notice announce={false}>Notes could not be written.</Notice>
        ) : null}
        {current === 'ready' ? 'Notes are ready.' : null}
      </div>
      {current === 'ready' && notes.data?.text ? (
        <>
          <Muted small>Written by AI from the transcript. Check it before you rely on it.</Muted>
          <div dir="auto">
            <Markdown>{notes.data.text}</Markdown>
          </div>
        </>
      ) : null}
      {facts.length || people.length ? (
        <Stack gap="small">
          <h4 className="font-medium">What this meeting added</h4>
          {people.map((person) => (
            <CandidateRecord key={person} id={person} />
          ))}
          {facts.map((fact) => (
            <Row key={fact.id}>
              <div>{fact.content}</div>
              {canEdit ? (
                <Button
                  size="small"
                  disabled={retract.isPending}
                  onClick={() => retract.mutate(fact.id)}
                >
                  Retract fact
                </Button>
              ) : null}
            </Row>
          ))}
          {retract.error ? <Notice error>{retract.error.message}</Notice> : null}
        </Stack>
      ) : null}
    </Stack>
  );
}
