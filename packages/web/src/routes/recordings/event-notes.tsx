import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { RecordingNotesStatus } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { Button, Markdown, Muted, Notice, Row, Stack, WithHint } from '../../ui/index.js';
import { CandidateRecord } from '../records/record-actions.js';
import { recordWriteFailure } from '../records/words.js';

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
  const { t, i18n } = useLingui();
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
      <WithHint
        label={t`AI notes`}
        hint={t`Written by AI from the transcript. Check before you rely on it.`}
      >
        <h3 className="font-medium">
          <Trans>AI notes</Trans>
        </h3>
      </WithHint>
      {notes.error ? (
        <Notice error>
          <Trans>Couldn’t load the notes. </Trans>
          <Button size="small" onClick={() => void notes.refetch()}>
            <Trans>Try again</Trans>
          </Button>
        </Notice>
      ) : null}
      <div role="status" className={current === 'ready' ? 'sr-only' : undefined}>
        {current === 'pending' ? (
          <Muted>
            <Trans>Writing the notes</Trans>
          </Muted>
        ) : null}
        {current === 'failed' ? (
          <Notice warning announce={false}>
            <Trans>Couldn’t write the notes.</Trans>
          </Notice>
        ) : null}
        {current === 'ready' ? t`Notes are ready.` : null}
      </div>
      {current === 'ready' && notes.data?.text ? (
        <div dir="auto">
          <Markdown>{notes.data.text}</Markdown>
        </div>
      ) : null}
      {facts.length || people.length ? (
        <Stack gap="small">
          <h4 className="font-medium">
            <Trans>What this meeting added</Trans>
          </h4>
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
                  <Trans>Remove fact</Trans>
                </Button>
              ) : null}
            </Row>
          ))}
          {retract.error ? (
            <Notice error>
              {i18n._(recordWriteFailure(retract.error, msg`Couldn’t remove the fact. Try again.`))}
            </Notice>
          ) : null}
        </Stack>
      ) : null}
    </Stack>
  );
}
