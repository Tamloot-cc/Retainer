import type { RecordActionInput } from '@retainer/sdk';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Button, Notice, Page } from '../../ui/index.js';
import { DraftCard } from '../agent/draft-card.js';
import { QueryError } from '../state.js';

function RecordActionCard({ input }: { input: RecordActionInput }) {
  const { session } = useWorkspace();
  const review = useQuery({
    queryKey: ['record-action', session.workspace.id, session.actor.id, input],
    queryFn: ({ signal }) => api.previewRecordAction(input, signal),
  });
  const confirm = useMutation({
    mutationFn: api.confirmRecordAction.bind(api),
  });
  if (confirm.data) {
    return (
      <Notice>
        {input.kind === 'delete' ? (
          'Record deleted.'
        ) : (
          <Link to="/r/$id" params={{ id: confirm.data.id }}>
            Open merged record
          </Link>
        )}
      </Notice>
    );
  }
  if (review.isPending) return <Notice>Loading preview…</Notice>;
  if (review.isError)
    return (
      <QueryError
        error={review.error}
        title="Couldn’t load the merge preview"
        retry={() => void review.refetch()}
        retrying={review.isFetching}
      />
    );
  const preview = review.data;
  const writable = canMutate(session) && session.actor.type === 'user';
  return (
    <DraftCard
      notice={
        confirm.error && (
          <QueryError
            error={confirm.error}
            title="Couldn’t confirm the merge"
            retry={() => {
              confirm.reset();
              void review.refetch();
            }}
          />
        )
      }
      actions={
        writable &&
        !confirm.error && (
          <Button
            variant="primary"
            disabled={confirm.isPending || review.isFetching}
            onClick={() =>
              confirm.mutate(
                preview.kind === 'delete'
                  ? {
                      kind: 'delete',
                      recordId: preview.record.id,
                      expectedUpdatedAt: preview.record.updatedAt,
                      fingerprint: preview.fingerprint,
                    }
                  : {
                      kind: 'merge',
                      recordId: preview.record.id,
                      mergedId: preview.merged.id,
                      keptUpdatedAt: preview.record.updatedAt,
                      mergedUpdatedAt: preview.merged.updatedAt,
                    },
              )
            }
          >
            {preview.kind === 'delete' ? 'Delete record' : 'Merge records'}
          </Button>
        )
      }
    >
      {preview.kind === 'delete' ? (
        <>
          <p>
            Delete{' '}
            <strong className="wrap-anywhere">{preview.record.label ?? preview.record.id}</strong>.
          </p>
          {preview.records.length > 0 && (
            <>
              <p>This action also deletes these related records.</p>
              <ul aria-label="Related records to delete">
                {preview.records.map(({ object, count }) => (
                  <li key={object}>
                    {object} · {count}
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      ) : (
        <>
          <p>
            Merge{' '}
            <strong className="wrap-anywhere">{preview.merged.label ?? preview.merged.id}</strong>{' '}
            into{' '}
            <strong className="wrap-anywhere">{preview.record.label ?? preview.record.id}</strong>.
          </p>
          <p>
            The surviving record keeps the combined history and values under Retainer’s merge rules.
          </p>
          <ul aria-label="Merged record impact">
            <li>Incoming record links · {preview.impact.relations}</li>
            <li>Direct event links · {preview.impact.events}</li>
            <li>Fact rows · {preview.impact.facts}</li>
          </ul>
        </>
      )}
      {!writable && <Notice>Write access is required to confirm this action.</Notice>}
    </DraftCard>
  );
}

export function RecordActionReviewPage() {
  const { workspaceId, recordId, mergedId } = useParams({ strict: false }) as {
    workspaceId: string;
    recordId: string;
    mergedId?: string;
  };
  const { session } = useWorkspace();
  return (
    <Page title={mergedId ? 'Review record merge' : 'Review record deletion'}>
      {workspaceId === session.workspace.id ? (
        <RecordActionCard
          input={mergedId ? { kind: 'merge', recordId, mergedId } : { kind: 'delete', recordId }}
        />
      ) : (
        <Notice error>This record action is unavailable in the current workspace.</Notice>
      )}
    </Page>
  );
}
