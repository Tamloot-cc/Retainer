import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type {
  FeatureBuildAction,
  FeatureBuildKind,
  FeatureBuildProblem,
  FeatureBuildReceipt,
} from '@retainer/sdk';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { useDraftPreview } from '../../api/feature-activity.js';
import { OperationFailure } from '../../ui/failure.js';
import { Button, Muted, Notice, Page } from '../../ui/index.js';
import { DraftCard } from '../agent/draft-card.js';
import { DashboardView } from '../dashboards/dashboard-view.js';
import { dashboardKey } from '../dashboards/keys.js';
import { ViewBuildPreview } from '../views/chat-block.js';

const labels: Record<FeatureBuildAction, MessageDescriptor> = {
  pin: msg`Save dashboard`,
  save_view: msg`Save view`,
  update: msg`Update`,
  save_as_new: msg`Save as new`,
};

export function BuildProblems({
  problems,
  warning = false,
}: {
  problems: FeatureBuildProblem[];
  warning?: boolean;
}) {
  if (!problems.length) return null;
  return (
    <Notice error={!warning}>
      <ul>
        {problems.map(({ message, path, statement, part, at }) => (
          <li key={JSON.stringify([path, statement, part, at, message])}>
            {(path ?? statement ?? part) && (
              <strong>
                {path ?? statement ?? part}
                {at ? ` ${at}` : ''} ·{' '}
              </strong>
            )}
            {message}
          </li>
        ))}
      </ul>
    </Notice>
  );
}

function KeptBuild({
  feature,
  receipt,
  currentDraft,
}: {
  feature: FeatureBuildKind;
  receipt: FeatureBuildReceipt;
  currentDraft: string;
}) {
  const { t } = useLingui();
  const { savedId } = receipt;
  const { session } = useWorkspace();
  const view = useQuery({
    queryKey: [session.workspace.id, 'build-kept-view', savedId],
    queryFn: ({ signal }) => api.view(savedId ?? '', signal),
    enabled: feature === 'view' && !!savedId,
  });
  function statusText() {
    if (currentDraft !== receipt.draftId) return t`Another revision was kept.`;
    return t`Saved`;
  }
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <span role="status">{statusText()}</span>
      {savedId && feature === 'dashboard' && (
        <Link to="/dashboards/$id" params={{ id: savedId }}>
          <Trans>Open dashboard</Trans>
        </Link>
      )}
      {savedId && view.data && (
        <Link to="/o/$object" params={{ object: view.data.object }} search={{ view: savedId }}>
          <Trans>Open saved view</Trans>
        </Link>
      )}
    </div>
  );
}

export function BuildPreview({
  draftId,
  feature,
  title,
  chatId,
  standalone = false,
  historical = false,
  journey = false,
  onPublished,
}: {
  draftId: string;
  feature?: FeatureBuildKind;
  title?: string;
  chatId?: string;
  standalone?: boolean;
  historical?: boolean;
  journey?: boolean;
  onPublished?: (id: string) => void;
}) {
  const { t, i18n } = useLingui();
  const { session, staff } = useWorkspace();
  const client = useQueryClient();
  const heading = useId();
  const [opened, setOpened] = useState(false);
  const enabled = !historical || opened;
  const queryKey = [session.workspace.id, 'build', draftId];
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => api.featureBuild(draftId, signal),
    enabled,
    retry: false,
  });
  const keep = useMutation({
    mutationFn: (action: FeatureBuildAction) => api.keepFeatureBuild(draftId, action),
    onSuccess: async (_receipt, _action) => {
      await Promise.all([
        client.invalidateQueries({ queryKey: [session.workspace.id, 'build'] }),
        client.invalidateQueries({ queryKey: dashboardKey(session.workspace.id) }),
        client.invalidateQueries({ queryKey: [session.workspace.id, 'views'] }),
      ]);
    },
    onError: () => void query.refetch(),
  });
  const data = query.data;
  useDraftPreview(
    data?.feature ?? 'dashboard',
    chatId ? { chatId, draftKey: `${draftId}:0:0` } : undefined,
    enabled && data?.status === 'pending',
    !!data?.problems?.length || !!data?.warnings?.length,
  );
  const view = data?.view;
  const openable = !!view && !data?.problems?.length;
  const actions = data?.actions ?? [];
  const sharesWithWorkspace =
    staff && actions.some((action) => ['pin', 'save_view', 'save_as_new'].includes(action));
  const audience = useId();
  const target = useId();
  const targetName = actions.includes('update') ? data?.target?.name : undefined;
  const card = (
    <DraftCard
      notice={keep.error && <Notice error>{<OperationFailure error={keep.error} />}</Notice>}
      actionDetails={
        <>
          {sharesWithWorkspace && (
            <p id={audience}>
              <Muted>
                <Trans>New items are visible to this workspace.</Trans>
              </Muted>
            </p>
          )}
          {targetName && (
            <p id={target} className="text-sm text-muted-foreground wrap-anywhere">
              <Trans>Updating</Trans>{' '}
              <bdi className="font-medium text-foreground">{targetName}</bdi>
            </p>
          )}
        </>
      }
      actions={
        enabled &&
        data?.status !== 'kept' &&
        (actions.length > 0 || openable) && (
          <>
            {view && openable && (
              <Link
                to="/o/$object"
                params={{ object: view.preview.object }}
                search={{ build: draftId }}
              >
                <Trans>Open</Trans>
              </Link>
            )}
            {actions.map((action) => (
              <Button
                key={action}
                size="small"
                variant={action === 'save_as_new' ? 'outline' : 'primary'}
                disabled={keep.isPending}
                aria-describedby={[
                  heading,
                  sharesWithWorkspace ? audience : null,
                  action === 'update' && targetName ? target : null,
                ]
                  .filter(Boolean)
                  .join(' ')}
                onClick={() => keep.mutate(action)}
              >
                {action === 'update' && targetName
                  ? data?.feature === 'dashboard'
                    ? t`Update dashboard`
                    : t`Update view`
                  : i18n._(labels[action])}
              </Button>
            ))}
          </>
        )
      }
    >
      <h2 id={heading} dir="auto" className={'text-sm font-medium wrap-anywhere'}>
        {data?.title ?? title ?? t`Draft preview`}
      </h2>
      {!enabled ? (
        <Button size="small" onClick={() => setOpened(true)} aria-describedby={heading}>
          <Trans>Open preview</Trans>
        </Button>
      ) : query.error ? (
        <Notice error>{<OperationFailure error={query.error} read />}</Notice>
      ) : !data ? (
        <p className="text-sm text-muted-foreground">
          <Trans>Loading preview…</Trans>
        </p>
      ) : data.receipt ? (
        <KeptBuild feature={data.feature} receipt={data.receipt} currentDraft={draftId} />
      ) : (
        <>
          {data.status === 'expired' && (
            <Notice warning>
              <Trans>This draft has expired. Ask the agent to prepare it again.</Trans>
            </Notice>
          )}
          {data.status === 'pending' && !canMutate(session) && (
            <Notice>
              <Trans>Write access is required to keep this draft.</Trans>
            </Notice>
          )}
          {data.target?.name && (
            <p className="text-xs text-muted-foreground">
              {data.target.name} ·{' '}
              {data.target.visibility &&
                (data.target.visibility === 'private' ? t`Private` : t`Shared with workspace`)}
            </p>
          )}
          {data.target?.stale && (
            <Notice warning>
              <Trans>
                The target changed or is unavailable. Ask the agent to prepare the update again.
              </Trans>
            </Notice>
          )}
          <BuildProblems problems={data.problems ?? []} />
          {data.program && <DashboardView program={data.program} />}
          {<BuildProblems warning problems={data.warnings ?? []} />}
          {view && openable && <ViewBuildPreview {...view} />}
        </>
      )}
    </DraftCard>
  );
  return standalone ? <Page title={t`Review draft`}>{card}</Page> : card;
}

export function BuildReviewPage() {
  const { t } = useLingui();
  const { workspaceId, draftId } = useParams({ strict: false }) as {
    workspaceId: string;
    draftId: string;
  };
  const { session } = useWorkspace();
  if (workspaceId === session.workspace.id) return <BuildPreview draftId={draftId} standalone />;
  return (
    <Page title={t`Review draft`}>
      <Notice error>
        <Trans>This draft is unavailable in the current workspace.</Trans>
      </Notice>
    </Page>
  );
}
