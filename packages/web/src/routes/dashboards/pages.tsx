import { Trans, useLingui } from '@lingui/react/macro';
import { type SavedDashboard, sameActor, type UpdateDashboard } from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import {
  Ellipsis,
  LayoutDashboard,
  MessageSquare,
  MessageSquarePlus,
  Sparkles,
} from 'lucide-react';
import { lazy, Suspense, useContext, useId, useState } from 'react';
import { api, hasScope, useWorkspace } from '../../api/client.js';
import { useSavedFeatureOpen } from '../../api/feature-activity.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { actorLabel } from '../../provenance/index.js';
import {
  ActionGroup,
  Button,
  Dialog,
  Empty,
  Input,
  Loading,
  Notice,
  Page,
  RelativeTime,
} from '../../ui/index.js';
import { Menu, MenuAction, MenuLink, MenuSeparator } from '../../ui/menu.js';
import { canStart } from '../agent/chats-search.js';
import { newChat } from '../agent/first-message.js';
import { OperationFailure } from '../automations/failure.js';
import { DeveloperContext, useSimple } from '../developer.js';
import { QueryError, useReport } from '../state.js';
import { UndoReport } from '../undo-report.js';
import { dashboardKey } from './keys.js';

const DashboardView = lazy(() =>
  import('./dashboard-view.js').then(({ DashboardView }) => ({ default: DashboardView })),
);

export function DashboardsPage() {
  const { t } = useLingui();
  const simple = useSimple();
  const { session } = useWorkspace();
  const list = useQuery({
    queryKey: [...dashboardKey(session.workspace.id), 'list'],
    queryFn: (context) =>
      readWithStaleData(context, () => api.dashboards(undefined, context.signal)),
  });
  const canBuild = canStart('dashboard', session);
  const data = !list.error || isTransientReadError(list.error) ? list.data : undefined;
  return (
    <Page
      title={t`Dashboards`}
      icon={<LayoutDashboard size={16} />}
      actions={
        canBuild ? (
          <Button asChild touch>
            <Link to="/chat" search={{ new: 'dashboard' }}>
              <MessageSquarePlus size={14} /> <Trans>New dashboard</Trans>
            </Link>
          </Button>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-4">
        {list.error ? (
          <QueryError
            error={list.error}
            title={data ? t`Couldn’t refresh dashboards` : t`Couldn’t load dashboards`}
            stale={data ? t`Showing the last loaded dashboards.` : undefined}
            retry={() => void list.refetch()}
            retrying={list.isFetching}
          />
        ) : null}
        {list.isPending ? (
          <Loading>
            <Trans>Loading dashboards…</Trans>
          </Loading>
        ) : data?.dashboards.length ? (
          <ul className="divide-y divide-border rounded-lg border border-border">
            {data.dashboards.map((dashboard) => (
              <li key={dashboard.id}>
                <Link
                  to="/dashboards/$id"
                  params={{ id: dashboard.id }}
                  className="flex items-center gap-3 px-4 py-3 text-sm hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <LayoutDashboard
                    size={16}
                    className="shrink-0 text-muted-foreground"
                    aria-hidden
                  />
                  <span className="min-w-0 flex-1 truncate font-medium" dir="auto">
                    {dashboard.name}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {dashboard.visibility === 'workspace' ? t`Shared` : t`Private`}
                  </span>
                  <span className="hidden text-xs text-muted-foreground sm:inline">
                    <RelativeTime at={dashboard.updatedAt} />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        ) : list.isSuccess ? (
          <Empty
            title={t`No dashboards yet`}
            description={
              canBuild
                ? t`Ask the agent for a dashboard, such as “deals by stage this quarter”, then pin it.`
                : t`Dashboards shared with you will appear here.`
            }
            action={
              canBuild || (simple && !session.agentAvailable) ? undefined : (
                <Button asChild touch>
                  <Link to="/chat">
                    <Trans>Open chat</Trans>
                  </Link>
                </Button>
              )
            }
          />
        ) : null}
      </div>
    </Page>
  );
}

function firstDashboardMessage(dashboard: SavedDashboard) {
  const backticks = dashboard.program.match(/`+/g) ?? [];
  const fence = '`'.repeat(Math.max(3, ...backticks.map((run) => run.length + 1)));
  const issues = dashboard.issues
    .map(({ statement, message }) => `- ${statement}: ${message}`)
    .join('\n');
  return [
    issues
      ? `Fix my dashboard "${dashboard.name}". These queries need attention:\n${issues}`
      : `I'd like to change my dashboard "${dashboard.name}". Use this saved program as the starting point and ask me what to change.`,
    `Saved dashboard ID: ${dashboard.id}. Revision (expectedUpdatedAt): ${dashboard.updatedAt}.`,
    `${fence}text\n${dashboard.program}\n${fence}`,
  ].join('\n\n');
}

function DashboardDetail({
  dashboard,
  refreshFailure,
}: {
  dashboard: SavedDashboard;
  refreshFailure: React.ReactNode;
}) {
  const { t } = useLingui();
  useSavedFeatureOpen('dashboard', dashboard.id, dashboard.issues.length > 0);
  const { session } = useWorkspace();
  const simple = useSimple();
  const canAsk = canStart('dashboard', session);
  const { set: setView } = useContext(DeveloperContext);
  const client = useQueryClient();
  const navigate = useNavigate();
  const base = dashboardKey(session.workspace.id);
  const detail = [...base, 'detail', dashboard.id];
  const editable = hasScope(session, 'write');
  const canManage = editable && !simple;
  const owned = sameActor(session.actor, dashboard.createdBy);
  const [dialog, setDialog] = useState<'rename' | 'delete'>();
  const [draft, setDraft] = useState('');
  const nameField = useId();
  const [renameRevision, setRenameRevision] = useState('');
  const openChat = useMutation({
    mutationFn: async () => {
      // The detail cache can still contain a program read before a schema rename.
      const current = await api.dashboard(dashboard.id);
      client.setQueryData(detail, current);
      const chat = await newChat(firstDashboardMessage(current));
      return { chatId: chat.id, current };
    },
    onSuccess: ({ chatId }) => {
      void navigate({
        to: '/chat/$id',
        params: { id: chatId },
      });
    },
  });
  const change = useMutation({
    mutationFn: (input: UpdateDashboard) => api.updateDashboard(dashboard.id, input),
    onSuccess: (updated) => {
      client.setQueryData(detail, updated);
      void client.invalidateQueries({ queryKey: [...base, 'list'] });
      if (updated.chatId)
        void client.invalidateQueries({ queryKey: [...base, 'chat', updated.chatId] });
      setDialog(undefined);
    },
  });
  const report = useReport();
  const remove = useMutation({
    mutationFn: () => api.deleteDashboard(dashboard.id),
    onSuccess: async ({ undo }) => {
      const refresh = () => client.invalidateQueries({ queryKey: [...base, 'list'] });
      void refresh();
      await navigate({ to: '/dashboards' });
      client.removeQueries({ queryKey: detail });
      report(
        <UndoReport id={undo.id} onUndone={refresh}>
          <Trans>
            Deleted <bdi>{dashboard.name}</bdi>.
          </Trans>
        </UndoReport>,
      );
    },
  });
  const error = openChat.error ?? change.error ?? remove.error;
  const busy = change.isPending || remove.isPending;
  const close = () => {
    if (busy) return;
    change.reset();
    remove.reset();
    setDialog(undefined);
  };
  return (
    <Page
      title={dashboard.name}
      eyebrow={t`Dashboards`}
      eyebrowLink={{ to: '/dashboards' }}
      actions={
        <>
          {(!simple || canAsk) && (
            <Button
              variant="outline"
              size="small"
              touch
              disabled={openChat.isPending}
              onClick={() => openChat.mutate()}
            >
              <Sparkles size={14} aria-hidden />
              {dashboard.issues.length ? t`Fix with agent` : t`Edit with agent`}
            </Button>
          )}
          {canManage || (dashboard.chatId && (!simple || session.agentAvailable)) ? (
            <Menu
              label={t`Dashboard actions`}
              align="end"
              trigger={
                <Button
                  variant="ghost"
                  size="iconSmall"
                  aria-label={t`Dashboard actions`}
                  disabled={busy}
                  touch
                >
                  <Ellipsis size={16} />
                </Button>
              }
            >
              {dashboard.chatId ? (
                <MenuLink>
                  <Link
                    to="/chat/$id"
                    params={{ id: dashboard.chatId }}
                    search={{ dashboard: dashboard.id, dashboardRevision: dashboard.updatedAt }}
                  >
                    <MessageSquare size={15} aria-hidden />
                    <Trans>Open source chat</Trans>
                  </Link>
                </MenuLink>
              ) : null}
              {dashboard.chatId && canManage ? <MenuSeparator /> : null}
              {canManage ? (
                <>
                  {owned ? (
                    <MenuAction
                      onSelect={() =>
                        change.mutate({
                          visibility: dashboard.visibility === 'private' ? 'workspace' : 'private',
                          expectedUpdatedAt: dashboard.updatedAt,
                        })
                      }
                    >
                      {dashboard.visibility === 'private'
                        ? t`Share with workspace`
                        : t`Make private`}
                    </MenuAction>
                  ) : null}
                  <MenuAction
                    onSelect={() => {
                      change.reset();
                      setDraft(dashboard.name);
                      setRenameRevision(dashboard.updatedAt);
                      setDialog('rename');
                    }}
                  >
                    <Trans>Rename</Trans>
                  </MenuAction>
                  <MenuAction
                    destructive
                    onSelect={() => {
                      remove.reset();
                      setDialog('delete');
                    }}
                  >
                    <Trans>Delete</Trans>
                  </MenuAction>
                </>
              ) : null}
            </Menu>
          ) : null}
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {refreshFailure}
        <p className="text-sm text-muted-foreground">
          <Trans>Created by</Trans> {actorLabel(dashboard.createdBy)} ·{' '}
          {dashboard.visibility === 'workspace' ? t`Shared with workspace` : t`Private`}
        </p>
        {simple && dashboard.issues.length > 0 && !canAsk && (
          <Notice>
            {editable ? (
              <>
                <Trans>Chat is unavailable.</Trans>{' '}
                <Button size="small" touch onClick={() => setView('off')}>
                  <Trans>Open in Standard</Trans>
                </Button>
              </>
            ) : (
              t`Ask a workspace admin to help fix this dashboard.`
            )}
          </Notice>
        )}
        {error && !dialog ? <Notice error>{<OperationFailure error={error} />}</Notice> : null}
        <Suspense
          fallback={
            <Loading>
              <Trans>Loading dashboard…</Trans>
            </Loading>
          }
        >
          <DashboardView saved program={dashboard.program} issues={dashboard.issues} />
        </Suspense>
      </div>
      <Dialog
        open={!!dialog}
        onOpenChange={(open) => {
          if (!open) close();
        }}
        title={dialog === 'delete' ? t`Delete dashboard?` : t`Rename dashboard`}
        closeDisabled={busy}
        description={
          dialog === 'delete' ? t`“${dashboard.name}” will be removed from Dashboards.` : undefined
        }
      >
        {error ? <Notice error>{<OperationFailure error={error} />}</Notice> : null}
        {dialog === 'rename' ? (
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (draft.trim())
                change.mutate({ name: draft.trim(), expectedUpdatedAt: renameRevision });
            }}
          >
            <div className="flex flex-col gap-1 text-sm">
              <label htmlFor={nameField}>
                <Trans>Name</Trans>
              </label>
              <Input
                id={nameField}
                value={draft}
                maxLength={100}
                onChange={(event) => setDraft(event.target.value)}
              />
            </div>
            <ActionGroup className="justify-end">
              <Button type="button" onClick={close} disabled={busy}>
                <Trans>Cancel</Trans>
              </Button>
              <Button type="submit" variant="primary" disabled={busy || !draft.trim()}>
                <Trans>Rename</Trans>
              </Button>
            </ActionGroup>
          </form>
        ) : (
          <ActionGroup className="justify-end">
            <Button onClick={close} disabled={busy}>
              <Trans>Cancel</Trans>
            </Button>
            <Button variant="destructive" onClick={() => remove.mutate()} disabled={busy}>
              <Trans>Delete dashboard</Trans>
            </Button>
          </ActionGroup>
        )}
      </Dialog>
    </Page>
  );
}

export function DashboardPage() {
  const { t } = useLingui();
  const { id } = useParams({ strict: false }) as { id: string };
  const { session } = useWorkspace();
  const dashboard = useQuery({
    queryKey: [...dashboardKey(session.workspace.id), 'detail', id],
    queryFn: (context) => readWithStaleData(context, () => api.dashboard(id, context.signal)),
  });
  const data =
    !dashboard.error || isTransientReadError(dashboard.error) ? dashboard.data : undefined;
  const failure = dashboard.error ? (
    <QueryError
      error={dashboard.error}
      title={data ? t`Couldn’t refresh this dashboard` : t`Couldn’t load this dashboard`}
      stale={data ? t`Showing the last loaded dashboard.` : undefined}
      retry={() => void dashboard.refetch()}
      retrying={dashboard.isFetching}
    />
  ) : null;
  if (!data)
    return (
      <Page title={t`Dashboard`} eyebrow={t`Dashboards`} eyebrowLink={{ to: '/dashboards' }}>
        {failure ?? (
          <Loading>
            <Trans>Loading dashboard…</Trans>
          </Loading>
        )}
      </Page>
    );
  return <DashboardDetail key={id} dashboard={data} refreshFailure={failure} />;
}
