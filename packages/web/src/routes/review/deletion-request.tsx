import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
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
import { dropRecords, plural } from '../records/record-actions.js';
import { describeImpact } from '../records/write-model.js';
import { QueryError, recordTitle } from '../state.js';

/** Why a request takes no decision. One still pending has no records left. */
const closedLabel = { pending: 'Already deleted', approved: 'Approved', declined: 'Declined' };

/** An agent's request to delete records, decided as a whole. */
export function DeletionRequestCard({
  id,
  onDecided,
  preview = false,
}: {
  id: string;
  onDecided?: (message: string) => void;
  preview?: boolean;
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
      dropRecords(client, session.workspace.id, result.deletedRecordIds);
    },
  });
  if (request.isPending) return <Notice>Loading the deletion request…</Notice>;
  if (request.isError)
    return (
      <QueryError
        error={request.error}
        title="Couldn’t load the deletion request"
        retry={() => void request.refetch()}
        retrying={request.isFetching}
      />
    );
  const { records, related, reason, requestedBy, createdAt, status, changed, fingerprint } =
    request.data;
  const pending = status === 'pending' && records.length > 0;
  const busy = decide.isPending || request.isFetching;
  return (
    <ReviewCard>
      <ReviewCardHeader
        leading={<ReviewIcon icon={Trash2} />}
        title={
          preview
            ? records.length
              ? `Delete ${plural(records.length, 'record', 'records')}?`
              : 'Delete records?'
            : records.length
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
            {pending ? 'Needs approval' : closedLabel[status]}
          </Badge>
        }
      />
      <ReviewCardBody>
        <ReviewReason>{reason}</ReviewReason>
        {decide.error ? (
          <QueryError
            error={decide.error}
            title="Couldn’t update the deletion request"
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
          <ReviewText>
            Approving also deletes {describeImpact(related, schema.objects)} linked to them.
          </ReviewText>
        ) : null}
      </ReviewCardBody>
      {pending && preview ? (
        <ReviewCardFooter>
          <Button asChild>
            <Link
              to="/deletion-requests/$workspaceId/$requestId"
              params={{ workspaceId: session.workspace.id, requestId: id }}
            >
              Review deletion
            </Link>
          </Button>
        </ReviewCardFooter>
      ) : pending && canMutate(session) && session.actor.type === 'user' ? (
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
