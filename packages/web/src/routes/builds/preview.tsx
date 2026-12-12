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
import { Button, Muted, Notice, Page } from '../../ui/index.js';
import { DraftCard } from '../agent/draft-card.js';
import { CustomerDisclosurePanel, CustomerPreview } from '../customer-agents/preview.js';
import { DashboardView } from '../dashboards/dashboard-view.js';
import { dashboardKey } from '../dashboards/keys.js';
import { ProposalApprovalNote, RoutineDraftContent } from '../routines/chat-block.js';
import { routinesKey } from '../routines/model.js';
import { proposalText } from '../routines/routine-draft.js';
import { ViewBuildPreview } from '../views/chat-block.js';

const labels: Record<FeatureBuildAction, string> = {
  pin: 'Pin',
  save_view: 'Save view',
  update: 'Update',
  save_as_new: 'Save as new',
  propose: 'Propose',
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
  const { savedId } = receipt;
  const { session } = useWorkspace();
  const view = useQuery({
    queryKey: [session.workspace.id, 'build-kept-view', savedId],
    queryFn: ({ signal }) => api.view(savedId ?? '', signal),
    enabled: feature === 'view' && !!savedId,
  });
  const routine = useQuery({
    queryKey: [...routinesKey(session.workspace.id), 'build-kept', savedId],
    queryFn: ({ signal }) => api.routine(savedId ?? '', signal),
    enabled: feature === 'routine' && !!savedId,
  });
  const proposal = routine.data?.versions.find((version) => version.id === receipt.revision);
  const status =
    currentDraft !== receipt.draftId
      ? 'Another revision was kept.'
      : receipt.action === 'propose'
        ? proposal
          ? proposalText(proposal.state)
          : 'Proposed for admin approval.'
        : receipt.action === 'pin'
          ? 'Pinned'
          : 'Saved';
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <span role="status">{status}</span>
      {savedId && feature === 'dashboard' && (
        <Link to="/dashboards/$id" params={{ id: savedId }}>
          Open dashboard
        </Link>
      )}
      {savedId && feature === 'customer_agent' && (
        <Link to="/customer-agents/$id" params={{ id: savedId }}>
          Open customer agent
        </Link>
      )}
      {savedId && feature === 'routine' && (
        <Link to="/routines/$id" params={{ id: savedId }}>
          {canMutate(session, 'admin') && (!proposal || proposal.state === 'proposed')
            ? 'Review and approve'
            : 'Open routine'}
        </Link>
      )}
      {savedId && view.data && (
        <Link to="/o/$object" params={{ object: view.data.object }} search={{ view: savedId }}>
          Open saved view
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
  historical = false,
}: {
  draftId: string;
  feature?: FeatureBuildKind;
  title?: string;
  chatId?: string;
  historical?: boolean;
}) {
  const { session, staff } = useWorkspace();
  const client = useQueryClient();
  const heading = useId();
  const [opened, setOpened] = useState(false);
  const enabled = !historical || feature === 'routine' || opened;
  const queryKey = [session.workspace.id, 'build', draftId];
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => api.featureBuild(draftId, signal),
    enabled,
    retry: false,
    refetchInterval: ({ state: { data, error } }) => {
      const preview = data?.routine?.checked.preview;
      return !historical &&
        !error &&
        data?.status === 'pending' &&
        preview?.available &&
        !preview.done
        ? 2_000
        : false;
    },
  });
  const keep = useMutation({
    mutationFn: (action: FeatureBuildAction) => api.keepFeatureBuild(draftId, action),
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: [session.workspace.id, 'build'] }),
        client.invalidateQueries({ queryKey: dashboardKey(session.workspace.id) }),
        client.invalidateQueries({ queryKey: [session.workspace.id, 'views'] }),
        client.invalidateQueries({ queryKey: routinesKey(session.workspace.id) }),
        client.invalidateQueries({ queryKey: [session.workspace.id, 'customer-agents'] }),
      ]);
    },
    onError: () => void query.refetch(),
  });
  const data = query.data;
  const preview = data?.routine?.checked.preview;
  const pollError =
    query.error && data?.status === 'pending' && preview?.available && !preview.done
      ? query.error.message
      : undefined;
  useDraftPreview(
    data?.feature === 'customer_agent' ? 'routine' : (data?.feature ?? 'dashboard'),
    chatId ? { chatId, draftKey: `${draftId}:0:0` } : undefined,
    enabled && data?.status === 'pending' && data.feature !== 'customer_agent',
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
  return (
    <DraftCard
      notice={keep.error && <Notice error>{keep.error.message}</Notice>}
      actionDetails={
        <>
          {actions.includes('propose') && data?.feature === 'routine' && <ProposalApprovalNote />}
          {sharesWithWorkspace && (
            <p id={audience}>
              <Muted>New items are visible to this workspace.</Muted>
            </p>
          )}
          {targetName && (
            <p id={target} className="text-sm text-muted-foreground wrap-anywhere">
              Updating <bdi className="font-medium text-foreground">{targetName}</bdi>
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
                Open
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
                {action === 'update' && data?.target?.name
                  ? data.feature === 'dashboard'
                    ? 'Update dashboard'
                    : 'Update view'
                  : action === 'propose' && data?.target
                    ? 'Propose new version'
                    : labels[action]}
              </Button>
            ))}
          </>
        )
      }
    >
      <h2
        id={heading}
        dir="auto"
        className={
          (data?.feature ?? feature) === 'routine'
            ? 'text-base font-semibold [overflow-wrap:anywhere]'
            : 'text-sm font-medium wrap-anywhere'
        }
      >
        {data?.title ?? title ?? 'Draft preview'}
      </h2>
      {!enabled ? (
        <Button size="small" onClick={() => setOpened(true)} aria-describedby={heading}>
          Open preview
        </Button>
      ) : query.error && !pollError ? (
        <Notice error>{query.error.message}</Notice>
      ) : !data ? (
        <p className="text-sm text-muted-foreground">Loading preview…</p>
      ) : data.receipt ? (
        <KeptBuild feature={data.feature} receipt={data.receipt} currentDraft={draftId} />
      ) : (
        <>
          {data.status === 'expired' && (
            <Notice>This draft has expired. Ask the agent to prepare it again.</Notice>
          )}
          {data.status === 'pending' && !canMutate(session) && (
            <Notice>Write access is required to keep this draft.</Notice>
          )}
          {data.target?.name && data.feature !== 'routine' && (
            <p className="text-xs text-muted-foreground">
              {data.target.name} ·{' '}
              {data.target.visibility &&
                (data.target.visibility === 'private' ? 'Private' : 'Shared with workspace')}
            </p>
          )}
          {data.target?.stale && (
            <Notice>
              The target changed or is unavailable. Ask the agent to prepare the update again.
            </Notice>
          )}
          <BuildProblems problems={data.problems ?? []} />
          {data.program && <DashboardView program={data.program} />}
          <BuildProblems warning problems={data.warnings ?? []} />
          {view && openable && <ViewBuildPreview {...view} />}
          {data.customerAgent && (
            <>
              <p className="whitespace-pre-wrap text-sm">{data.customerAgent.instructions}</p>
              {data.disclosure && <CustomerDisclosurePanel disclosure={data.disclosure} />}
              {data.status === 'pending' && !data.problems?.length && canMutate(session) && (
                <CustomerPreview id={draftId} definition={data.customerAgent} />
              )}
            </>
          )}
          {data.routine && (
            <>
              {data.target?.name && data.target.name !== data.title && (
                <Muted small>New version of {data.target.name}</Muted>
              )}
              <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
                {data.routine.description}
              </p>
              <RoutineDraftContent
                checked={data.routine.checked}
                definition={data.routine}
                pollError={pollError}
                prepared
              />
            </>
          )}
        </>
      )}
    </DraftCard>
  );
}

export function BuildReviewPage() {
  const { workspaceId, draftId } = useParams({ strict: false }) as {
    workspaceId: string;
    draftId: string;
  };
  const { session } = useWorkspace();
  return (
    <Page title="Review draft">
      {workspaceId === session.workspace.id ? (
        <BuildPreview draftId={draftId} />
      ) : (
        <Notice error>This draft is unavailable in the current workspace.</Notice>
      )}
    </Page>
  );
}
