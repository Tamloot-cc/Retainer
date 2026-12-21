import { Trans, useLingui } from '@lingui/react/macro';
import type { RecordActionInput } from '@retainer/sdk';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Button, Notice, Page } from '../../ui/index.js';
import { DraftCard } from '../agent/draft-card.js';
import { LocalizedQueryError } from '../state.js';

function RecordActionCard({ input }: { input: RecordActionInput }) {
  const { t } = useLingui();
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
        <Link to="/r/$id" params={{ id: confirm.data.id }}>
          <Trans>Open merged record</Trans>
        </Link>
      </Notice>
    );
  }
  if (review.isPending)
    return (
      <Notice>
        <Trans>Loading preview…</Trans>
      </Notice>
    );
  if (review.isError)
    return (
      <LocalizedQueryError
        error={review.error}
        title={t`Couldn’t load the merge preview`}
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
          <LocalizedQueryError
            error={confirm.error}
            title={t`Couldn’t confirm the merge`}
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
              confirm.mutate({
                kind: 'merge',
                recordId: preview.record.id,
                mergedId: preview.merged.id,
                keptUpdatedAt: preview.record.updatedAt,
                mergedUpdatedAt: preview.merged.updatedAt,
              })
            }
          >
            <Trans>Merge records</Trans>
          </Button>
        )
      }
    >
      <p>
        <Trans>Merge </Trans>
        <strong className="wrap-anywhere">{preview.merged.label ?? preview.merged.id}</strong>
        <Trans> into </Trans>
        <strong className="wrap-anywhere">{preview.record.label ?? preview.record.id}</strong>.
      </p>
      <p>
        <Trans>
          The surviving record keeps the combined history and values under Retainer’s merge rules.
        </Trans>
      </p>
      <ul aria-label={t`Merged record impact`}>
        <li>
          <Trans>Incoming record links · {preview.impact.relations}</Trans>
        </li>
        <li>
          <Trans>Direct event links · {preview.impact.events}</Trans>
        </li>
        <li>
          <Trans>Fact rows · {preview.impact.facts}</Trans>
        </li>
      </ul>
      {!writable && (
        <Notice>
          <Trans>Write access is required to confirm this action.</Trans>
        </Notice>
      )}
    </DraftCard>
  );
}

export function RecordActionReviewPage() {
  const { t } = useLingui();
  const { workspaceId, recordId, mergedId } = useParams({ strict: false }) as {
    workspaceId: string;
    recordId: string;
    mergedId: string;
  };
  const { session } = useWorkspace();
  return (
    <Page title={t`Review record merge`}>
      {workspaceId === session.workspace.id ? (
        <RecordActionCard input={{ kind: 'merge', recordId, mergedId }} />
      ) : (
        <Notice error>
          <Trans>This record action is unavailable in the current workspace.</Trans>
        </Notice>
      )}
    </Page>
  );
}
