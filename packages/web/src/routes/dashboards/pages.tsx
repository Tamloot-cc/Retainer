import { Trans, useLingui } from '@lingui/react/macro';
import {
  type DashboardSummary,
  type SavedDashboard,
  type Session,
  sameActor,
} from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import {
  ArrowRight,
  LayoutDashboard,
  Lock,
  MessageSquare,
  MessageSquarePlus,
  Pencil,
  Trash2,
  Users,
} from 'lucide-react';
import { lazy, type ReactNode, Suspense, useContext, useEffect, useRef, useState } from 'react';
import { api, hasScope, useWorkspace } from '../../api/client.js';
import { useSavedFeatureOpen } from '../../api/feature-activity.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { actorLabel } from '../../provenance/actor.js';
import { Button, Empty, Loading, Notice, Page } from '../../ui/index.js';
import { MenuAction, MenuLink, MenuSeparator } from '../../ui/menu.js';
import { usePhoneLayout } from '../../ui/phone-layout.js';
import { canStart } from '../agent/chats-search.js';
import { newChat } from '../agent/first-message.js';
import { skillMessage } from '../agent/skills.js';
import { OperationFailure } from '../automations/failure.js';
import { QueryError } from '../state.js';
import { type StripTab, TabStrip } from '../tab-strip.js';
import { AgentLine, useSimple, ViewContext } from '../view.js';
import { usePinned } from '../views/last-view.js';
import {
  type DashboardDialog,
  DeleteDashboard,
  RenameDashboard,
  useChangeDashboard,
} from './dialogs.js';
import { dashboardKey } from './keys.js';
import {
  dashboardOrderKey,
  openingDashboard,
  pinnedDashboardKey,
  rememberDashboard,
} from './opening.js';
import { dashboardSuggestions } from './suggestions.js';

const DashboardView = lazy(() =>
  import('./dashboard-view.js').then(({ DashboardView }) => ({ default: DashboardView })),
);

function useDashboardList(session: Session) {
  const list = useQuery({
    queryKey: [...dashboardKey(session.workspace.id), 'list'],
    queryFn: (context) =>
      readWithStaleData(context, () => api.dashboards(undefined, context.signal)),
  });
  return {
    list,
    dashboards: !list.error || isTransientReadError(list.error) ? list.data?.dashboards : undefined,
  };
}

function ListError({
  list,
  loaded,
}: Pick<ReturnType<typeof useDashboardList>, 'list'> & { loaded: boolean }) {
  const { t } = useLingui();
  return list.error ? (
    <QueryError
      error={list.error}
      title={loaded ? t`Couldn’t refresh dashboards` : t`Couldn’t load dashboards`}
      stale={loaded ? t`Showing the last loaded dashboards.` : undefined}
      retry={() => void list.refetch()}
      retrying={list.isFetching}
    />
  ) : null;
}

/** `/dashboards`: opens a dashboard, or offers a first one. */
export function DashboardsPage() {
  const { t } = useLingui();
  const simple = useSimple();
  const { session } = useWorkspace();
  const navigate = useNavigate();
  const { list, dashboards } = useDashboardList(session);
  const canBuild = canStart('dashboard', session);
  const opening =
    dashboards && openingDashboard(dashboards, session.workspace.id, session.actor.id)?.id;
  useEffect(() => {
    if (opening) void navigate({ to: '/dashboards/$id', params: { id: opening }, replace: true });
  }, [opening, navigate]);
  return (
    <Page title={t`Dashboards`} icon={<LayoutDashboard size={16} />}>
      {!opening && <ListError list={list} loaded={!!dashboards} />}
      {list.isPending || opening ? (
        <Loading>
          <Trans>Loading dashboards…</Trans>
        </Loading>
      ) : !dashboards ? null : canBuild ? (
        <FirstDashboard />
      ) : (
        <Empty
          title={t`No dashboards yet`}
          action={
            simple && !session.agentAvailable ? undefined : (
              <Button asChild touch>
                <Link to="/chat">
                  <Trans>Open chat</Trans>
                </Link>
              </Button>
            )
          }
        />
      )}
    </Page>
  );
}

function FirstDashboard() {
  const { i18n } = useLingui();
  const { schema } = useWorkspace();
  const navigate = useNavigate();
  const start = useMutation({
    mutationFn: (text: string) => newChat(skillMessage({ kind: 'dashboard' }, text)),
  });
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-5 md:pt-12">
      <div className="flex flex-col gap-1">
        <h2 className="text-xl font-semibold tracking-tight">
          <Trans>What do you want to keep an eye on?</Trans>
        </h2>
        <p className="text-sm text-muted-foreground">
          <Trans>Pick one to start, or describe your own. The agent builds it in a chat.</Trans>
        </p>
      </div>
      {start.error ? (
        <Notice error>
          <OperationFailure error={start.error} />
        </Notice>
      ) : null}
      <ul className="grid gap-3 sm:grid-cols-2">
        {dashboardSuggestions(schema, i18n).map((text) => (
          <li key={text}>
            <Button
              touch
              disabled={start.isPending || start.isSuccess}
              onClick={() =>
                start.mutate(text, {
                  onSuccess: ({ id }) => void navigate({ to: '/chat/$id', params: { id } }),
                })
              }
              className="h-auto min-h-14 w-full justify-between gap-3 rounded-xl px-4 py-3 text-start whitespace-normal md:h-auto"
            >
              <span className="min-w-0 wrap-anywhere" dir="auto">
                {text}
              </span>
              <ArrowRight
                size={16}
                aria-hidden
                className="shrink-0 text-muted-foreground rtl:rotate-180"
              />
            </Button>
          </li>
        ))}
      </ul>
      <div>
        <Button asChild touch>
          <Link to="/chat" search={{ new: 'dashboard' }}>
            <MessageSquarePlus size={14} aria-hidden /> <Trans>Describe your own</Trans>
          </Link>
        </Button>
      </div>
    </div>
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

function DashboardBody({
  dashboard,
  failure,
}: {
  dashboard: SavedDashboard;
  /** What went wrong with the last action or refresh. */
  failure: ReactNode;
}) {
  const { t } = useLingui();
  useSavedFeatureOpen('dashboard', dashboard.id, dashboard.issues.length > 0);
  const { session } = useWorkspace();
  const simple = useSimple();
  const { set: setView } = useContext(ViewContext);
  useEffect(
    () => rememberDashboard(session.workspace.id, dashboard.id),
    [session.workspace.id, dashboard.id],
  );
  return (
    <>
      {failure}
      {simple && dashboard.issues.length > 0 && !canStart('dashboard', session) && (
        <Notice>
          {hasScope(session, 'write') ? (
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
      <Suspense
        fallback={
          <Loading>
            <Trans>Loading dashboard…</Trans>
          </Loading>
        }
      >
        <DashboardView saved program={dashboard.program} issues={dashboard.issues} />
      </Suspense>
    </>
  );
}

/** `/dashboards/:id`: one dashboard, with the others as tabs above it. */
export function DashboardPage() {
  const { t, i18n } = useLingui();
  const { id } = useParams({ strict: false }) as { id: string };
  const { session } = useWorkspace();
  const workspace = session.workspace.id;
  const simple = useSimple();
  const phone = usePhoneLayout();
  const client = useQueryClient();
  const navigate = useNavigate();
  const base = dashboardKey(workspace);
  const { list, dashboards } = useDashboardList(session);
  const detail = useQuery({
    queryKey: [...base, 'detail', id],
    queryFn: (context) => readWithStaleData(context, () => api.dashboard(id, context.signal)),
  });
  const data = !detail.error || isTransientReadError(detail.error) ? detail.data : undefined;
  const listed = dashboards?.find((dashboard) => dashboard.id === id);
  const current: DashboardSummary | undefined = data ?? (detail.error ? undefined : listed);
  const [pinned, setPinned] = usePinned(pinnedDashboardKey(workspace));
  const [dialog, setDialog] = useState<DashboardDialog>();
  const canAsk = canStart('dashboard', session);
  const canManage = hasScope(session, 'write') && !simple;
  const openChat = useMutation({
    mutationFn: async (target: string) => {
      // The detail cache can still contain a program read before a schema rename.
      const fresh = await api.dashboard(target);
      client.setQueryData([...base, 'detail', target], fresh);
      return newChat(firstDashboardMessage(fresh));
    },
  });
  const openId = useRef(id);
  useEffect(() => {
    openId.current = id;
  }, [id]);
  const editWithAgent = () =>
    openChat.mutate(id, {
      // Someone who moved to another tab, or left the page, stays where they are.
      onSuccess: (chat) => {
        if (openId.current === id) void navigate({ to: '/chat/$id', params: { id: chat.id } });
      },
    });
  const share = useChangeDashboard();
  const actionError =
    (openChat.variables === id && openChat.error) ||
    (share.variables?.id === id && share.error) ||
    null;
  const tab = (dashboard: DashboardSummary): StripTab => ({
    id: dashboard.id,
    name: dashboard.id === id && data ? data.name : dashboard.name,
    icon: LayoutDashboard,
    onlyYou: (dashboard.id === id && data ? data : dashboard).visibility === 'private',
  });
  const tabs = [
    ...(dashboards ?? []).map(tab),
    // One the list lacks: just saved, or no longer there.
    ...(listed ? [] : [data ? { ...tab(data), fixed: true } : missingTab(id, t`Dashboard`)]),
  ];
  const failure = (
    <>
      <ListError list={list} loaded={!!dashboards} />
      {detail.error ? (
        <QueryError
          error={detail.error}
          title={data ? t`Couldn’t refresh this dashboard` : t`Couldn’t load this dashboard`}
          stale={data ? t`Showing the last loaded dashboard.` : undefined}
          retry={() => void detail.refetch()}
          retrying={detail.isFetching}
        />
      ) : null}
      {actionError ? (
        <Notice error>
          <OperationFailure error={actionError} />
        </Notice>
      ) : null}
    </>
  );
  const showSource = !!current?.chatId && (!simple || session.agentAvailable);
  return (
    <Page
      layout="fill"
      title={t`Dashboards`}
      icon={<LayoutDashboard size={16} />}
      actions={
        <>
          {data && (!simple || canAsk) && (
            <Button
              variant="outline"
              touch
              className="pointer-coarse:min-w-11"
              disabled={openChat.isPending}
              onClick={editWithAgent}
            >
              <MessageSquare size={14} aria-hidden />
              <span className="max-sm:sr-only">
                {data.issues.length ? t`Fix with agent` : t`Edit with agent`}
              </span>
            </Button>
          )}
          {canAsk && (
            <Button asChild variant="primary" touch className="pointer-coarse:min-w-11">
              <Link to="/chat" search={{ new: 'dashboard' }}>
                <MessageSquarePlus size={14} aria-hidden />
                <span className="max-sm:sr-only">
                  <Trans>New dashboard</Trans>
                </span>
              </Link>
            </Button>
          )}
        </>
      }
    >
      <AgentLine
        className="shrink-0 border-b border-border px-3 py-2 md:px-5"
        id={id}
        read={['get_dashboard']}
        write={['save_dashboard']}
      />
      <div className="@container/view shrink-0 border-b border-border bg-muted/40 px-1 md:px-5">
        <nav
          aria-label={t`Dashboards`}
          className="relative flex min-h-10 min-w-0 items-end pt-1 pointer-coarse:min-h-12"
        >
          {list.isPending && !data ? null : (
            <TabStrip
              tabs={tabs}
              selected={id}
              phone={phone}
              orderKey={dashboardOrderKey(workspace, session.actor.id)}
              pinned={pinned}
              onPin={setPinned}
              onSelect={(next) => void navigate({ to: '/dashboards/$id', params: { id: next } })}
              labels={{
                open: (name) => t`Dashboard: ${name}`,
                menu: t`Dashboard actions`,
                list: t`Dashboards`,
                all: t`All dashboards`,
                pin: t`Open this one first`,
                unpin: t`Stop opening this one first`,
                pinned: t`Opens first`,
              }}
              menuDetail={
                current && (
                  <>
                    <Trans>Created by</Trans> {actorLabel(current.createdBy, i18n)} ·{' '}
                    {current.visibility === 'workspace' ? t`Shared with workspace` : t`Only you`}
                  </>
                )
              }
            >
              {showSource && current?.chatId ? (
                <MenuLink>
                  <Link
                    to="/chat/$id"
                    params={{ id: current.chatId }}
                    search={{ dashboard: current.id, dashboardRevision: current.updatedAt }}
                  >
                    <MessageSquare size={14} aria-hidden />
                    <Trans>Open source chat</Trans>
                  </Link>
                </MenuLink>
              ) : null}
              {current && canManage ? (
                <>
                  {sameActor(session.actor, current.createdBy) ? (
                    <MenuAction
                      onSelect={() =>
                        share.mutate({
                          id: current.id,
                          visibility: current.visibility === 'private' ? 'workspace' : 'private',
                          expectedUpdatedAt: current.updatedAt,
                        })
                      }
                    >
                      {current.visibility === 'private' ? <Users size={14} /> : <Lock size={14} />}
                      {current.visibility === 'private' ? t`Share with workspace` : t`Make private`}
                    </MenuAction>
                  ) : null}
                  <MenuAction onSelect={() => setDialog({ kind: 'rename', dashboard: current })}>
                    <Pencil size={14} />
                    <Trans>Rename</Trans>
                  </MenuAction>
                  <MenuSeparator />
                  <MenuAction
                    destructive
                    onSelect={() => setDialog({ kind: 'delete', dashboard: current })}
                  >
                    <Trash2 size={14} />
                    <Trans>Delete</Trans>
                  </MenuAction>
                </>
              ) : null}
            </TabStrip>
          )}
        </nav>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-3 md:px-5 md:py-4">
        {data ? (
          <DashboardBody key={id} dashboard={data} failure={failure} />
        ) : (
          <>
            {failure}
            {detail.isPending && (
              <Loading>
                <Trans>Loading dashboard…</Trans>
              </Loading>
            )}
          </>
        )}
      </div>
      {dialog?.dashboard.id === id && dialog.kind === 'rename' ? (
        <RenameDashboard dashboard={dialog.dashboard} onClose={() => setDialog(undefined)} />
      ) : null}
      {dialog?.dashboard.id === id && dialog.kind === 'delete' ? (
        <DeleteDashboard dashboard={dialog.dashboard} onClose={() => setDialog(undefined)} />
      ) : null}
    </Page>
  );
}

const missingTab = (id: string, name: string): StripTab => ({
  id,
  name,
  icon: LayoutDashboard,
  fixed: true,
});
