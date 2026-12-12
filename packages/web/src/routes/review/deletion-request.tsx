import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { Trash2 } from 'lucide-react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { ActorBadge } from '../../provenance/index.js';
import {
  Badge,
  Button,
  Notice,
  Page,
  RecordAvatar,
  RecordLink,
  RelativeTime,
} from '../../ui/index.js';
import {
  ReviewCard,
  ReviewCardBody,
  ReviewCardFooter,
  ReviewCardHeader,
  ReviewIcon,
  ReviewReason,
  ReviewText,
} from '../../ui/review.js';
import { plural } from '../records/record-actions.js';
import { objectByName, QueryError, recordTitle } from '../state.js';

/** An agent's request to delete records, decided as a whole. */
export function DeletionRequestCard({
  id,
  onDecided,
}: {
  id: string;
  onDecided?: (message: string) => void;
}) {
  const { session, schema } = useWorkspace(),
    client = useQueryClient();
  const request = useQuery({
    queryKey: [session.workspace.id, 'deletion-request', id],
    queryFn: ({ signal }) => api.deletionRequest(id, signal),
  });
  const decide = useMutation({
    mutationFn: (fingerprint: string | undefined) =>
      fingerprint ? api.approveDeletion(id, fingerprint) : api.declineDeletion(id),
    onSuccess: (result) => {
      onDecided?.(
        result.status === 'approved'
          ? `Deleted ${plural(result.deletedRecordIds.length, 'record', 'records')}.`
          : 'Deletion request declined.',
      );
      return client.invalidateQueries({ queryKey: [session.workspace.id] });
    },
  });
  if (request.isPending) return <Notice>Loading the deletion request…</Notice>;
  if (request.isError)
    return <QueryError error={request.error} retry={() => void request.refetch()} />;
  const { records, related, reason, requestedBy, createdAt, status, changed, fingerprint } =
    request.data;
  const pending = status === 'pending' && records.length > 0;
  const busy = decide.isPending || request.isFetching;
  return (
    <ReviewCard>
      <ReviewCardHeader
        leading={<ReviewIcon icon={Trash2} />}
        title={
          records.length
            ? `Delete ${plural(records.length, 'record', 'records')}`
            : 'Delete records'
        }
        meta={
          <>
            <ActorBadge actor={requestedBy} />
            <RelativeTime at={createdAt} />
          </>
        }
        status={
          <Badge tone={pending ? 'pending' : 'neutral'}>
            {pending
              ? 'Needs approval'
              : status === 'pending'
                ? 'Already deleted'
                : status === 'approved'
                  ? 'Approved'
                  : 'Declined'}
          </Badge>
        }
      />
      <ReviewCardBody>
        <ReviewReason>{reason}</ReviewReason>
        {decide.error ? (
          <QueryError
            error={decide.error}
            retry={() => {
              decide.reset();
              void request.refetch();
            }}
          />
        ) : pending && changed ? (
          <Notice warning>
            These records, or the ones deleted with them, changed since this was requested. Check
            them again before you approve.
          </Notice>
        ) : null}
        {records.length ? (
          <ul
            aria-label="Records to delete"
            className="max-h-80 space-y-1.5 overflow-y-auto text-sm"
          >
            {records.map((record) => (
              <li key={record.id}>
                <RecordLink
                  id={record.id}
                  wrap
                  avatar={
                    <RecordAvatar
                      id={record.id}
                      name={recordTitle(record)}
                      object={record.object}
                    />
                  }
                >
                  {recordTitle(record)}
                </RecordLink>
              </li>
            ))}
          </ul>
        ) : null}
        {pending && related.length ? (
          <>
            <ReviewText>Approving also deletes these related records:</ReviewText>
            <ul aria-label="Related records to delete" className="text-sm">
              {related.map(({ object, count }) => {
                const type = objectByName(schema, object);
                return (
                  <li key={object}>
                    {plural(count, type?.labelSingular ?? object, type?.labelPlural ?? object)}
                  </li>
                );
              })}
            </ul>
          </>
        ) : null}
      </ReviewCardBody>
      {pending && canMutate(session) && session.actor.type === 'user' ? (
        <ReviewCardFooter>
          <Button disabled={busy} onClick={() => decide.mutate(undefined)}>
            Decline
          </Button>
          <Button
            variant="destructive"
            disabled={busy || !!decide.error}
            onClick={() => decide.mutate(fingerprint)}
          >
            Delete {plural(records.length, 'record', 'records')}
          </Button>
        </ReviewCardFooter>
      ) : null}
    </ReviewCard>
  );
}

/** The direct link to one request, which is the same one the inbox shows. */
export function DeletionRequestPage() {
  const { workspaceId, requestId } = useParams({ strict: false }) as {
    workspaceId: string;
    requestId: string;
  };
  const { session } = useWorkspace();
  return (
    <Page title="Review deletion request">
      {workspaceId === session.workspace.id ? (
        <DeletionRequestCard id={requestId} />
      ) : (
        <Notice error>This deletion request is unavailable in the current workspace.</Notice>
      )}
    </Page>
  );
}
