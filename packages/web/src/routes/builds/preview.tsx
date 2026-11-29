import type { FeatureBuildAction, FeatureBuildKind, FeatureBuildProblem, FeatureBuildReceipt } from '@retainer/sdk';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { useDraftPreview } from '../../api/feature-activity.js';
import { Button, Notice, Page } from '../../ui/index.js';
import { DraftCard } from '../agent/draft-card.js';
import { DashboardView } from '../dashboards/dashboard-view.js';
import { dashboardKey } from '../dashboards/keys.js';
import { ViewBuildPreview } from '../views/chat-block.js';

const labels: Record<FeatureBuildAction, string> = {
  pin: 'Pin', save_view: 'Save view', update: 'Update', save_as_new: 'Save as new', propose: 'Propose',
};

export function BuildProblems({ problems, warning = false }: {
  problems: FeatureBuildProblem[];
  warning?: boolean;
}) {
  if (!problems.length) return null;
  return (
    <Notice error={!warning}>
      <ul>
        {problems.map(({ message, path, statement }) => (
          <li key={JSON.stringify([path, statement, message])}>
            {(path ?? statement) && <strong>{path ?? statement} · </strong>}
            {message}
          </li>
        ))}
      </ul>
    </Notice>
  );
}

function KeptBuild({ feature, receipt }: { feature: FeatureBuildKind; receipt: FeatureBuildReceipt }) {
  const { savedId } = receipt;
  const { session } = useWorkspace();
  const view = useQuery({
    queryKey: [session.workspace.id, 'build-kept-view', savedId],
    queryFn: ({ signal }) => api.view(savedId ?? '', signal),
    enabled: feature === 'view' && !!savedId,
  });
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <span role="status">{receipt.action === 'propose' ? 'Proposed. An admin can review and approve it.' : receipt.action === 'pin' ? 'Pinned' : 'Saved'}</span>
      {savedId && feature === 'dashboard' && (
        <Link to="/dashboards/$id" params={{ id: savedId }}>Open dashboard</Link>
      )}
      {savedId && view.data && (
        <Link to="/o/$object" params={{ object: view.data.object }} search={{ view: savedId }}>Open saved view</Link>
      )}
    </div>
  );
}

export function BuildPreview({ draftId, title, chatId, historical = false }: {
  draftId: string; title?: string; chatId?: string; historical?: boolean;
}) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const heading = useId();
  const [opened, setOpened] = useState(false);
  const enabled = !historical || opened;
  const queryKey = [session.workspace.id, 'build', draftId];
  const query = useQuery({
    queryKey, queryFn: ({ signal }) => api.featureBuild(draftId, signal),
    enabled, retry: false,
  });
  const keep = useMutation({
    mutationFn: (action: FeatureBuildAction) => api.keepFeatureBuild(draftId, action),
    onSuccess: async () => {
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
  const actions = data?.actions ?? [];
  return (
    <DraftCard
      notice={keep.error && <Notice error>{keep.error.message}</Notice>}
      actions={enabled && data?.status !== 'kept' && (actions.length > 0 || view && !data?.problems?.length) && (
        <>
          {view && !data?.problems?.length && (
            <Link to="/o/$object" params={{ object: view.preview.object }} search={{ build: draftId }}>Open</Link>
          )}
          {actions.map((action) => (
            <Button key={action} size="small" variant={action === 'save_as_new' ? 'outline' : 'primary'}
              disabled={keep.isPending} aria-describedby={heading} onClick={() => keep.mutate(action)}>
              {action === 'update' && data?.target?.name ? `Update “${data.target.name}”` : labels[action]}
            </Button>
          ))}
        </>
      )}
    >
      <h2 id={heading} className="text-sm font-medium">{data?.title ?? title ?? 'Draft preview'}</h2>
      {!enabled ? (
        <Button size="small" onClick={() => setOpened(true)} aria-describedby={heading}>Open preview</Button>
      ) : query.error ? (
        <Notice error>{query.error.message}</Notice>
      ) : !data ? (
        <p className="text-sm text-muted-foreground">Loading preview…</p>
      ) : data.receipt ? (
        <KeptBuild feature={data.feature} receipt={data.receipt} />
      ) : (
        <>
          {data.status === 'expired' && <Notice>This draft has expired. Ask the agent to prepare it again.</Notice>}
          {data.status === 'pending' && !canMutate(session) && <Notice>Write access is required to keep this draft.</Notice>}
          {data.target?.name && <p className="text-xs text-muted-foreground">
            {data.target.name} · {data.target.visibility === 'private' ? 'Private' : 'Shared with workspace'}
          </p>}
          {data.target?.stale && <Notice>The target changed or is unavailable. Ask the agent to prepare the update again.</Notice>}
          <BuildProblems problems={data.problems ?? []} />
          {data.program && <DashboardView program={data.program} />}
          <BuildProblems warning problems={data.warnings ?? []} />
          {view && !data.problems?.length && <ViewBuildPreview {...view} />}
        </>
      )}
    </DraftCard>
  );
}

export function BuildReviewPage() {
  const { workspaceId, draftId } = useParams({ strict: false }) as { workspaceId: string; draftId: string };
  const { session } = useWorkspace();
  return (
    <Page title="Review draft">
      {workspaceId === session.workspace.id
        ? <BuildPreview draftId={draftId} />
        : <Notice error>This draft is unavailable in the current workspace.</Notice>}
    </Page>
  );
}
