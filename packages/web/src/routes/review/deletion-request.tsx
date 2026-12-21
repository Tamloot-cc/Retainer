import { plural as countPlural, msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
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
import { dropRecords } from '../records/record-actions.js';
import { describeImpact } from '../records/write-model.js';
import { LocalizedQueryError, recordTitle } from '../state.js';

/** Why a request takes no decision. One still pending has no records left. */
const closedLabel = {
  pending: msg`Already deleted`,
  approved: msg`Approved`,
  declined: msg`Declined`,
};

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
  const { t, i18n } = useLingui();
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
          ? t`Deleted ${countPlural(result.deletedRecordIds.length, { one: '# record', other: '# records' })}.`
          : t`Deletion request declined.`,
      );
      dropRecords(client, session.workspace.id, result.deletedRecordIds);
    },
  });
  if (request.isPending)
    return (
      <Notice>
        <Trans>Loading the deletion request…</Trans>
      </Notice>
    );
  if (request.isError)
    return (
      <LocalizedQueryError
        error={request.error}
        title={t`Couldn’t load the deletion request`}
        retry={() => void request.refetch()}
        retrying={request.isFetching}
      />
    );
  const { records, related, reason, requestedBy, createdAt, status, changed, fingerprint } =
    request.data;
  const pending = status === 'pending' && records.length > 0;
  const busy = decide.isPending || request.isFetching;
  const title = records.length
    ? t`Delete ${countPlural(records.length, { one: '# record', other: '# records' })}`
    : t`Delete records`;
  return (
    <ReviewCard>
      <ReviewCardHeader
        leading={<ReviewIcon icon={Trash2} />}
        title={preview ? `${title}?` : title}
        meta={
          <>
            <ActorBadge actor={requestedBy} />
            <RelativeTime at={createdAt} />
          </>
        }
        status={
          <Badge tone={pending ? 'pending' : 'neutral'}>
            {pending ? t`Needs approval` : i18n._(closedLabel[status])}
          </Badge>
        }
      />
      <ReviewCardBody>
        <ReviewReason>{reason}</ReviewReason>
        {decide.error ? (
          <LocalizedQueryError
            error={decide.error}
            title={t`Couldn’t update the deletion request`}
            copy={
              decide.error instanceof RetainerApiError && decide.error.code === 'record_changed'
                ? {
                    detail: t`The records changed since you opened this request. Look at them again before approving.`,
                    retry: t`Try again`,
                    retrying: t`Retrying…`,
                  }
                : undefined
            }
            retry={() => {
              decide.reset();
              void request.refetch();
            }}
          />
        ) : pending && changed ? (
          <Notice warning>
            <Trans>
              These records, or the ones deleted with them, changed since this was requested. Check
              them again before you approve.
            </Trans>
          </Notice>
        ) : null}
        {records.length ? (
          <ul
            aria-label={t`Records to delete`}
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
            <Trans>
              Approving also deletes {describeImpact(related, schema.objects, i18n)} linked to them.
            </Trans>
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
              <Trans>Review deletion</Trans>
            </Link>
          </Button>
        </ReviewCardFooter>
      ) : pending && canMutate(session) && session.actor.type === 'user' ? (
        <ReviewCardFooter>
          <Button disabled={busy} onClick={() => decide.mutate(undefined)}>
            <Trans>Decline</Trans>
          </Button>
          <Button
            variant="destructive"
            disabled={busy || !!decide.error}
            onClick={() => decide.mutate(fingerprint)}
          >
            {t`Delete ${countPlural(records.length, { one: '# record', other: '# records' })}`}
          </Button>
        </ReviewCardFooter>
      ) : null}
    </ReviewCard>
  );
}

/** The direct link to one request, which is the same one the inbox shows. */
export function DeletionRequestPage() {
  const { t } = useLingui();
  const { workspaceId, requestId } = useParams({ strict: false }) as {
    workspaceId: string;
    requestId: string;
  };
  const { session } = useWorkspace();
  return (
    <Page title={t`Review deletion request`}>
      {workspaceId === session.workspace.id ? (
        <DeletionRequestCard id={requestId} />
      ) : (
        <Notice error>
          <Trans>This deletion request is unavailable in the current workspace.</Trans>
        </Notice>
      )}
    </Page>
  );
}
