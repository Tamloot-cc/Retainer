import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
import {
  isIanaTimeZone,
  isOrganizationManager,
  jobPrepareInput,
  type Session,
} from '@retainer/shared';
import {
  QueryClient,
  QueryClientProvider,
  queryOptions,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  type LocationRewrite,
  Navigate,
  notFound,
  Outlet,
  RouterProvider,
  redirect,
  useRouterState,
  useSearch,
} from '@tanstack/react-router';
import { X } from 'lucide-react';
import {
  lazy,
  StrictMode,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createRoot } from 'react-dom/client';
import { toast } from 'sonner';
import {
  AccountContext,
  type AccountState,
  allWorkspaces,
  lastWorkspace,
  rememberWorkspace,
  useAccount,
} from './accounts/context.js';
import { type EntryFailure, entryFailure, entryMessages } from './accounts/entry-errors.js';
import { withoutSignInError } from './accounts/format.js';
import { simpleSidebarQuery } from './accounts/simple-sidebar.js';
import {
  type Account,
  account as accountApi,
  refreshSession,
  signOutOfAccount,
  staffDirectoryHref,
  staffWorkspaceHref,
  workspaceHref,
} from './api/account.js';
import {
  AuthContext,
  api,
  canMutate,
  openWorkspace,
  resetSessionTransport,
  useAuth,
  useWorkspace,
  WorkspaceContext,
} from './api/client.js';
import { UpdatingBanner } from './api/maintenance.js';
import { isTransientReadError, retryRead, startupRetry } from './api/read-errors.js';
import { SignIn } from './auth/sign-in.js';
import { useUiLanguage } from './locales/context.js';
import { isolate } from './locales/format.js';
import { loadUiLocale } from './locales/i18n.js';
import { keyLanguage, resolveLocale, type UiLocale } from './locales/preference.js';
import { UiLanguageProvider } from './locales/provider.js';
import { actorName } from './provenance/actor.js';
import { validateChatsSearch } from './routes/agent/chats-search.js';
import { useAgentQuestions, validateAgentSearch } from './routes/agents/state.js';
import { accessRequestsQuery } from './routes/automations/access-requests.js';
import { validateAutomationSearch } from './routes/automations/one.js';
import { validateAutomationsSearch } from './routes/automations/search.js';
import { CommandPalette } from './routes/command.js';
import { clearDrafts } from './routes/draft.js';
import { appLinksKey } from './routes/extensions/model.js';
import { validatePagesSearch } from './routes/pages/search.js';
import { useRecorderLink } from './routes/recordings/use-recorder.js';
import { PREVIEW_LIMIT, reviewPreviewQuery, schemaChangesQuery } from './routes/review/queries.js';
import {
  AppErrorBoundary,
  lazyRouteComponent,
  loadModule,
  RouteError,
} from './routes/route-loading.js';
import type { ReportFn, ViewSearch } from './routes/state.js';
import { QueryError, ReportContext, sortObjects } from './routes/state.js';
import {
  readViewLevel,
  useSimple,
  ViewContext,
  type ViewLevel,
  viewHintKey,
  writeViewLevel,
} from './routes/view.js';
import { useWhatsAppOn, validateWhatsAppSearch } from './routes/whatsapp/state.js';
import { HomeReviewContext } from './ui/home-navigation.js';
import { Button, Notice, Page, Shell, Splash } from './ui/index.js';
import { KeyLanguageMenu } from './ui/key-language.js';
import { hasShortcutLayer, matchesModifier } from './ui/keyboard.js';
import { commonMessages } from './ui/messages.js';
import { watchTheme } from './ui/theme.js';
import { Toaster } from './ui/toaster.js';
import { nextViewLevel } from './ui/view-level.js';

const onboarding = () => loadModule('onboarding', () => import('./accounts/onboarding.js'));
const LazyHostedFirstRun = lazy(() => onboarding().then((m) => ({ default: m.HostedFirstRun })));
const LazyWorkspaceSetup = lazy(() => onboarding().then((m) => ({ default: m.WorkspaceSetup })));

const LazyNewWorkspace = lazy(() =>
  loadModule('SettingsPage', () => import('./accounts/settings.js')).then((m) => ({
    default: m.NewWorkspaceDialog,
  })),
);

function workspaceSchemaQuery(client: QueryClient, workspaceId: string) {
  return queryOptions({
    ...startupRetry,
    queryKey: [workspaceId, 'schema'],
    queryFn: async ({ signal }) => {
      const result = await api.schema(signal);
      client.setQueryData([workspaceId, 'schema', result.workspace.schemaVersion], result);
      return result;
    },
  });
}

// Storage can be blocked even for a signed-in person. Keep failed writes
// scoped in memory across the account page and workspace route transitions.
const visitLevels = new Map<string, ViewLevel>();
const visitHints = new Set<string>();
// The Simple hint shows once per visit, until it is dismissed for good.
const hintsShown = new Set<string>();
const HINT_TOAST = 'simple-view-hint';
const KEY_TOAST = 'key-session';

function readPreferences(scope: string) {
  let hintDismissed = visitHints.has(scope);
  try {
    hintDismissed ||= localStorage.getItem(viewHintKey(scope)) === '1';
  } catch {
    /* Visit only. */
  }
  return {
    scope,
    level: visitLevels.get(scope) ?? readViewLevel(() => localStorage, scope),
    hintDismissed,
  };
}

function rememberHintDismissed(scope: string) {
  visitHints.add(scope);
  try {
    localStorage.setItem(viewHintKey(scope), '1');
  } catch {
    /* Visit only. */
  }
}

const actorRoleMessages = {
  admin: msg`Admin`,
  editor: msg`Editor`,
  viewer: msg`Viewer`,
  user: msg`User`,
  agent: msg`Agent`,
  system: msg`System`,
  integration: msg`Integration`,
};

const keyActorMessages = {
  agent: msg`This key represents an agent. Sign in with a personal user key to make changes.`,
  integration: msg`This key represents an integration. Sign in with a personal user key to make changes.`,
  system: msg`This key represents the system. Sign in with a personal user key to make changes.`,
};

function Layout() {
  const { t, i18n } = useLingui();

  const { session, signOut } = useAuth();
  const routeId = String(
    useRouterState({ select: (state) => state.matches.at(-1)?.routeId ?? '' }),
  );
  const accountState = useAccount();
  const [creating, setCreating] = useState(false);
  const [homeVisit, setHomeVisit] = useState(0);
  const commandOpener = useRef<HTMLElement | null>(null);
  const [command, setCommand] = useState(false);
  // Toasts that belong to one page, by the page they were made on.
  const pageReports = useRef(new Map<string | number, string>());
  const preferenceScope = JSON.stringify([
    session.workspace.id,
    session.actor.type,
    session.actor.id,
    ...(accountState?.staff ? ['staff'] : []),
  ]);
  // A new scope is read before its navigation renders.
  const [stored, setStored] = useState(() => readPreferences(preferenceScope));
  const preferences = stored.scope === preferenceScope ? stored : readPreferences(preferenceScope);
  if (preferences !== stored) setStored(preferences);
  const viewLevel = preferences.level;
  const dismissHint = () => {
    rememberHintDismissed(preferenceScope);
    setStored({ ...preferences, hintDismissed: true });
  };
  const view = useMemo(
    () => ({
      level: preferences.level,
      set: (level: ViewLevel) => {
        const { scope } = preferences;
        const focused = document.activeElement;
        if (writeViewLevel(() => localStorage, scope, level)) visitLevels.delete(scope);
        else visitLevels.set(scope, level);
        const choseMore = level !== 'simple';
        if (choseMore) rememberHintDismissed(scope);
        setStored({ scope, level, hintDismissed: preferences.hintDismissed || choseMore });
        requestAnimationFrame(() => {
          if (
            !(focused instanceof HTMLElement) ||
            focused === document.body ||
            document.activeElement !== document.body ||
            (focused.isConnected && focused.getClientRects().length)
          )
            return;
          const heading = document.querySelector<HTMLElement>('main h1, main h2');
          if (heading) {
            heading.tabIndex = -1;
            heading.focus({ preventScroll: true });
          }
        });
      },
    }),
    [preferences],
  );
  // A report that belongs to the page it was made on goes when the person
  // leaves that page (#147); others stay over the next screen until they time out.
  // A report's page is the browser's pathname; the router's subscription
  // only renders the shell again when it changes.
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const here = typeof window === 'undefined' ? pathname : window.location.pathname;
  // Leaving its page ends a page-scoped report, so coming back does not revive it.
  useEffect(() => {
    for (const [id, path] of pageReports.current)
      if (path !== here) {
        toast.dismiss(id);
        pageReports.current.delete(id);
      }
  }, [here]);
  // This layout's messages go with it (to the account page, on sign-out), and a
  // report from work that outlives it (another key) is dropped.
  const live = useRef(true);
  const reports = useRef(new Set<string | number>());
  useEffect(() => {
    live.current = true;
    const owned = reports.current;
    return () => {
      live.current = false;
      for (const id of owned) toast.dismiss(id);
      owned.clear();
    };
  }, []);
  const forget = useCallback((ended: { id: string | number }) => {
    reports.current.delete(ended.id);
    pageReports.current.delete(ended.id);
  }, []);
  const setReport = useCallback<ReportFn>(
    (node, options) => {
      if (!node || !live.current) return;
      // An error waits to be read and dismissed; other news leaves on its own.
      const ended = { onAutoClose: forget, onDismiss: forget };
      const id = options?.error
        ? toast.error(node, { ...ended, duration: Number.POSITIVE_INFINITY })
        : toast(node, ended);
      reports.current.add(id);
      if (options?.page) pageReports.current.set(id, options.page);
    },
    [forget],
  );
  const showHint = viewLevel === 'simple' && !preferences.hintDismissed;
  const client = useQueryClient();
  const schema = useQuery({
    ...workspaceSchemaQuery(client, session.workspace.id),
    refetchInterval: (query) => (query.state.data?.workspace.initialized === false ? 3000 : false),
  });
  const settingUp = schema.data?.workspace.initialized === false;
  // Simple's way to more tools: a toast once per visit. Closing it ends it for good.
  const hintActions = useRef({ dismissHint, switchLevel: view.set });
  const hintOpen = useRef(false);
  useEffect(
    () => () => {
      if (hintOpen.current) toast.dismiss(HINT_TOAST);
      hintOpen.current = false;
    },
    [],
  );
  hintActions.current = { dismissHint, switchLevel: view.set };
  // Signed in with an agent's or integration's key: a toast that stays for the session.
  const keyNotice =
    session.actor.type !== 'user' ? i18n._(keyActorMessages[session.actor.type]) : null;
  useEffect(() => {
    if (!keyNotice) return;
    toast(keyNotice, {
      id: KEY_TOAST,
      duration: Number.POSITIVE_INFINITY,
      dismissible: false,
      closeButton: false,
    });
    return () => {
      toast.dismiss(KEY_TOAST);
    };
  }, [keyNotice]);
  const wantHint = showHint && !!schema.data && !settingUp;
  useEffect(() => {
    if (!wantHint) {
      // Only a hint shown here: Sonner delivers a dismissal a frame later, and a
      // stray one would remove a hint created in that frame.
      if (hintOpen.current) toast.dismiss(HINT_TOAST);
      hintOpen.current = false;
      return;
    }
    if (hintsShown.has(preferenceScope)) return;
    hintsShown.add(preferenceScope);
    hintOpen.current = true;
    // Its own close button ends the hint for good; the app hiding it, or time, doesn't.
    toast(
      <span>
        <Trans>Looking for more tools? Choose Standard under Account → View.</Trans>{' '}
        <Button
          size="small"
          variant="outline"
          data-view-level-control=""
          className="mt-2"
          onClick={() => hintActions.current.switchLevel('off')}
        >
          <Trans>Switch to Standard</Trans>
        </Button>
        <Button
          variant="ghost"
          size="iconSmall"
          touch
          aria-label={i18n._(commonMessages.dismiss)}
          className="absolute end-1.5 top-1.5 text-muted-foreground"
          onClick={() => {
            hintActions.current.dismissHint();
            toast.dismiss(HINT_TOAST);
          }}
        >
          <X size={14} aria-hidden />
        </Button>
      </span>,
      { id: HINT_TOAST, duration: 10_000, dismissible: false, closeButton: false },
    );
  }, [wantHint, preferenceScope, i18n._]);
  const simpleSidebar = useQuery({
    ...simpleSidebarQuery(session.workspace.id, schema.data?.workspace.schemaVersion ?? 0),
    enabled: viewLevel === 'simple' && !!schema.data && !settingUp,
  });
  // Recordings (recording spec §12): for members who can write, once Recording is on.
  const recorder = useRecorderLink(session);
  const whatsappOn = useWhatsAppOn();
  const inbox = useQuery({
    ...reviewPreviewQuery(session.workspace.id),
    enabled: !settingUp,
    retry: false,
    staleTime: 60_000,
  });
  // Standalone apps members open signed in (extensions spec 8); accounts mode only.
  const apps = useQuery({
    queryKey: appLinksKey(session.workspace.id),
    enabled: viewLevel !== 'simple' && !settingUp && !!accountState && !accountState.staff,
    queryFn: ({ signal }) => api.extensionLinks(signal),
    retry: false,
    staleTime: 5 * 60_000,
  });
  const proposals = useQuery({
    ...schemaChangesQuery(session.workspace.id, 'proposed', undefined, PREVIEW_LIMIT),
    enabled: !settingUp,
    staleTime: 60_000,
  });
  const accessRequests = useQuery(
    accessRequestsQuery(
      session.workspace.id,
      !settingUp && !!accountState && !accountState.staff && canMutate(session),
    ),
  );
  // Agents' questions have their own read, so they count with Jobs off too.
  const agentQuestions = useAgentQuestions(session, { enabled: !settingUp, poll: 60_000 });
  const reviewCount =
    agentQuestions.questions.length +
    Object.values(inbox.data?.totals ?? {}).reduce((sum, count) => sum + count, 0) +
    (proposals.data?.total ?? 0) +
    (accessRequests.data?.items.length ?? 0);
  useEffect(() => {
    const refreshed = (event: Event) => {
      const schema = (event as CustomEvent<import('@retainer/shared').SchemaDescription>).detail;
      if (schema.workspace.id === session.workspace.id) {
        client.setQueryData([session.workspace.id, 'schema'], schema);
        client.setQueryData(
          [session.workspace.id, 'schema', schema.workspace.schemaVersion],
          schema,
        );
      }
    };
    window.addEventListener('retainer:schema-refreshed', refreshed);
    return () => window.removeEventListener('retainer:schema-refreshed', refreshed);
  }, [client, session.workspace.id]);
  useEffect(() => {
    if (settingUp) return;
    function key(e: KeyboardEvent) {
      if (
        !matchesModifier(e, 'k', true) ||
        hasShortcutLayer('[data-shortcut-sheet], [data-command-palette]')
      )
        return;
      // cmdk also uses Ctrl+K to move through results. The workspace chord
      // toggles the palette even during its focus transition.
      e.preventDefault();
      if (command) e.stopPropagation();
      if (e.repeat) return;
      if (!command) commandOpener.current = e.target instanceof HTMLElement ? e.target : null;
      setCommand(!command);
    }
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [command, settingUp]);
  // ⌘. steps through the View levels, only while the app itself is shown:
  // the loading, error and setup screens show no level to change. Unlike ⌘K
  // it works before the workspace is set up when the app is shown then
  // (signed in with a key).
  const appShown = !!schema.data && !(accountState && settingUp);
  useEffect(() => {
    if (!appShown) return;
    function key(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.repeat ||
        !matchesModifier(e, '.') ||
        hasShortcutLayer('[data-shortcut-sheet]')
      )
        return;
      e.preventDefault();
      view.set(nextViewLevel(view.level));
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [view, appShown]);
  if (!schema.data && !schema.error) return <Splash label={t`Loading workspace…`} />;
  if (!schema.data)
    return (
      <Page title="Retainer">
        <QueryError
          error={schema.error}
          title={t`Couldn’t load the workspace schema`}
          retry={() => void schema.refetch()}
          retrying={schema.isFetching}
        />
        <Button onClick={signOut}>
          <Trans>Sign out</Trans>
        </Button>
      </Page>
    );
  const staffBanner = accountState?.staff ? (
    <StaffWorkspaceBanner
      organization={accountState.organization.name}
      workspace={accountState.workspace.name}
    />
  ) : null;
  if (accountState && settingUp) {
    return (
      <Suspense fallback={<Splash label={t`Loading workspace setup…`} />}>
        {staffBanner}
        <LazyWorkspaceSetup state={accountState} onApplied={() => void schema.refetch()} />
      </Suspense>
    );
  }
  const objects = sortObjects(schema.data.objects);
  return (
    <WorkspaceContext.Provider
      value={{
        session,
        schema: schema.data,
        staff: !!accountState?.staff,
        accounts: !!accountState,
      }}
    >
      <ViewContext.Provider value={view}>
        <ReportContext.Provider value={setReport}>
          <Shell
            key={`shell:${preferenceScope}`}
            workspace={session.workspace.name}
            agentAvailable={session.agentAvailable === true}
            agentsAvailable={session.agentsAvailable === true}
            pagesAvailable={session.pagesAvailable === true}
            whatsappOn={whatsappOn}
            user={{
              name: actorName(session.actor, i18n),
              detail: accountState?.staff
                ? t`Platform admin`
                : i18n._(actorRoleMessages[accountState?.workspace.role ?? session.actor.type]),
            }}
            {...(accountState
              ? {
                  accounts: {
                    workspaces: (accountState.staff ? [] : allWorkspaces(accountState.account)).map(
                      ({ workspace: w, organization: o }) => ({
                        id: w.id,
                        name:
                          accountState.account.organizations.length > 1
                            ? `${w.name} · ${o.name}`
                            : w.name,
                        href: workspaceHref(w.slug),
                        current: w.id === accountState.workspace.id,
                      }),
                    ),
                    ...(accountState.organization.role &&
                    isOrganizationManager(accountState.organization.role)
                      ? { onNewWorkspace: () => setCreating(true) }
                      : {}),
                    ...(accountState.account.platformAdmin
                      ? { manageHref: staffDirectoryHref }
                      : {}),
                    email: accountState.account.user.email,
                  },
                }
              : {})}
            inboxCount={reviewCount}
            onHomeNavigate={() => setHomeVisit((visit) => visit + 1)}
            homeActive={routeId === '/' || routeId === '/sign-in' || routeId.startsWith('/review')}
            settingsActive={routeId === '/schema' || routeId.startsWith('/extensions')}
            apps={apps.data?.links ?? []}
            objects={objects.flatMap((o) =>
              o.class === 'calendar'
                ? []
                : [
                    {
                      name: o.nameSingular,
                      label: o.labelPlural,
                      class: o.class,
                    },
                  ],
            )}
            simpleSidebar={
              simpleSidebar.data
                ? {
                    tools: simpleSidebar.data.tools,
                    objects: simpleSidebar.data.objects
                      .filter((object) => object.visible)
                      .map((object) => object.name),
                    contact: schema.data.workspaceBindings?.current?.contact.object.name,
                  }
                : undefined
            }
            viewLevel={viewLevel}
            onViewLevelChange={view.set}
            onSignOut={signOut}
            onSearch={(opener) => {
              commandOpener.current = opener;
              setCommand(true);
            }}
            searchAvailable={!settingUp}
            recorder={settingUp ? undefined : recorder}
            keyLanguageMenu={accountState ? undefined : <KeyLanguageMenu />}
          >
            {staffBanner}
            <HomeReviewContext.Provider
              value={{
                count: reviewCount,
                visit: homeVisit,
                loading:
                  !settingUp &&
                  (inbox.isPending ||
                    proposals.isPending ||
                    accessRequests.isLoading ||
                    agentQuestions.query.isLoading),
              }}
            >
              <Outlet />
            </HomeReviewContext.Provider>
          </Shell>
          <CommandPalette
            key={`command:${preferenceScope}`}
            open={command}
            onOpenChange={setCommand}
            onHomeNavigate={() => setHomeVisit((visit) => visit + 1)}
            opener={commandOpener}
          />
          {accountState && creating ? (
            <Suspense fallback={null}>
              <LazyNewWorkspace
                open={creating}
                onOpenChange={setCreating}
                organizationId={accountState.organization.id}
              />
            </Suspense>
          ) : null}
        </ReportContext.Provider>
      </ViewContext.Provider>
    </WorkspaceContext.Provider>
  );
}
function validateSearch(raw: Record<string, unknown>): ViewSearch {
  const result: ViewSearch = {};
  for (const key of [
    'home',
    'tab',
    'cursor',
    'filter',
    'sort',
    'assertion',
    'fact',
    'record',
    'view',
    'draft',
    'build',
    'month',
    'object',
    'field',
    'status',
    'fields',
    'activity',
    'eventTypes',
    'q',
    'channel',
    'from',
    'to',
    'linked',
    'layout',
    'connect',
  ] as const)
    if (typeof raw[key] === 'string') result[key] = raw[key];
  return result;
}
const SimpleHome = lazyRouteComponent(() => import('./routes/review/review.js'), 'SimpleHomePage');
const Activity = lazyRouteComponent(() => import('./routes/events/activity.js'), 'ActivityPage');

function HomePage() {
  const { t } = useLingui();
  const search = useSearch({ strict: false }) as ViewSearch;
  const { count, loading, visit } = useContext(HomeReviewContext);
  const simpleLevel = useSimple();
  const { schema } = useWorkspace();
  const simple = simpleLevel && schema.workspace.initialized !== false;
  const explicitActivity = Object.keys(search).length > 0;
  // A level switch keeps the current Home surface and its open dialogs. The
  // next navigation to Home resolves the landing using the new preference.
  const [stored, setStored] = useState(() => ({
    visit,
    explicitActivity,
    simple: simple && !explicitActivity,
  }));
  let landing = stored;
  if (landing.visit !== visit || landing.explicitActivity !== explicitActivity) {
    landing = { visit, explicitActivity, simple: simple && !explicitActivity };
    setStored(landing);
  }
  if (landing.simple) return <SimpleHome />;
  if (loading && !explicitActivity) return <Splash label={t`Loading Home…`} />;
  return <HomeLanding openReviewByDefault={!explicitActivity && count > 0} />;
}

function HomeLanding({ openReviewByDefault }: { openReviewByDefault: boolean }) {
  // Keep the chosen view mounted when activity filters or pending counts change.
  const [openReview] = useState(openReviewByDefault);
  return openReview ? <Navigate to="/review" replace /> : <Activity />;
}

const rootRoute = createRootRoute({
  component: function RootLayout() {
    const accountPage = useRouterState({
      select: (state) => state.matches.some((match) => match.routeId === '/account'),
    });
    return (
      <>
        {/* Inside the router, so messages may hold links. Before the layout, so it
            listens before the layout's first effects send anything. */}
        <Toaster />
        {accountPage ? <Outlet /> : <Layout />}
      </>
    );
  },
  validateSearch,
  notFoundComponent: function NotFoundPage() {
    const { t } = useLingui();
    return (
      <Page title={t`Page not found`}>
        <Link to="/">
          <Trans>Go home</Trans>
        </Link>
      </Page>
    );
  },
  errorComponent: RouteError,
});

const agentsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/agents',
  component: function AgentsLayout() {
    const { t } = useLingui();
    const { session } = useAuth();
    return session.agentsAvailable ? (
      <Outlet />
    ) : (
      <Page title={t`Agents are unavailable`}>
        <Link to="/">
          <Trans>Go home</Trans>
        </Link>
      </Page>
    );
  },
});

const jobsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/jobs',
  beforeLoad: ({ location }) => {
    if (/\/jobs\/?$/.test(location.pathname)) throw notFound();
  },
  component: function JobsLayout() {
    const { t } = useLingui();
    const { session } = useAuth();
    return session.jobsAvailable ? (
      <Outlet />
    ) : (
      <Page title={t`Jobs are unavailable`}>
        <Link to="/">
          <Trans>Go home</Trans>
        </Link>
      </Page>
    );
  },
});

const chatRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/chat',
  component: function ChatLayout() {
    const { t } = useLingui();
    const { session } = useAuth();
    return session.agentAvailable ? (
      <Outlet />
    ) : (
      <Page title={t`Chat is unavailable`}>
        <p className="text-sm text-muted-foreground">
          <Trans>The workspace agent isn’t set up.</Trans>
        </p>
        <Link to="/">
          <Trans>Go home</Trans>
        </Link>
      </Page>
    );
  },
});

const dashboardsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/dashboards',
  component: function DashboardsLayout() {
    const { t } = useLingui();
    const { session } = useAuth();
    return session.agentAvailable ? (
      <Outlet />
    ) : (
      <Page title={t`Dashboards are unavailable`}>
        <Link to="/">
          <Trans>Go home</Trans>
        </Link>
      </Page>
    );
  },
});

const pagesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/pages',
  validateSearch: validatePagesSearch,
});

// The chat is a child, so the list stays as it was while chats open and close.
const whatsappRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/whatsapp',
  validateSearch: validateWhatsAppSearch,
  component: lazyRouteComponent(() => import('./routes/whatsapp/page.js'), 'WhatsAppPage'),
});

const accountRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/account',
  loader: async () => {
    if (!workspaceSlug) throw notFound();
    try {
      const readStartedAt = performance.now();
      const account = await accountApi.me();
      await loadUiLocale(resolveLocale(account.user.uiLanguage)).catch(() => {});
      return { account, readStartedAt };
    } catch (error) {
      if (error instanceof RetainerApiError && error.status === 401)
        throw redirect({ href: '/app/account', reloadDocument: true });
      throw error;
    }
  },
  component: lazyRouteComponent(() => import('./accounts/your-account.js'), 'WorkspaceAccountPage'),
});

const routeTree = rootRoute.addChildren([
  accountRoute,
  whatsappRoute.addChildren([createRoute({ getParentRoute: () => whatsappRoute, path: '$chat' })]),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/builds/$workspaceId/$draftId',
    component: lazyRouteComponent(() => import('./routes/builds/preview.js'), 'BuildReviewPage'),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/deletion-requests/$workspaceId/$requestId',
    component: lazyRouteComponent(
      () => import('./routes/review/deletion-request.js'),
      'DeletionRequestPage',
    ),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/record-actions/$workspaceId/$recordId/merge/$mergedId',
    component: lazyRouteComponent(
      () => import('./routes/records/action-review.js'),
      'RecordActionReviewPage',
    ),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    beforeLoad: ({ search }) => {
      if (
        search.assertion ||
        [
          'schema',
          'pendingAssertions',
          'mergeSuggestions',
          'deletionRequests',
          'unresolvedParticipants',
          'jobQuestions',
        ].includes(search.tab ?? '')
      ) {
        throw redirect({ to: '/review', search });
      }
    },
    component: HomePage,
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/calendar',
    validateSearch: (search: Record<string, unknown>) => {
      const { date, period, zone } = search;
      const parsed =
        typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
          ? new Date(`${date}T00:00:00Z`)
          : undefined;
      return {
        date:
          parsed && Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === date
            ? (date as string)
            : undefined,
        period:
          period === 'day' || period === 'week' || period === 'month' || period === 'agenda'
            ? period
            : undefined,
        zone: typeof zone === 'string' && isIanaTimeZone(zone) ? zone : undefined,
      };
    },
    component: lazyRouteComponent(() => import('./routes/calendars/page.js'), 'CalendarsPage'),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/review',
    component: lazyRouteComponent(() => import('./routes/review/review.js'), 'ReviewPage'),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/sign-in',
    component: lazyRouteComponent(() => import('./routes/review/review.js'), 'ReviewPage'),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/o/$object',
    component: lazyRouteComponent(() => import('./routes/views/objects.js'), 'ObjectPage'),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/activity',
    beforeLoad: ({ search }) => {
      throw redirect({ to: '/', search: { ...search, home: 'activity' } });
    },
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/r/$id',
    component: lazyRouteComponent(() => import('./routes/records/record.js'), 'RecordPage'),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/e/$id',
    component: lazyRouteComponent(() => import('./routes/events/event.js'), 'EventPage'),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/recordings',
    component: lazyRouteComponent(() => import('./routes/recordings/page.js'), 'RecordingsPage'),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/schema',
    component: lazyRouteComponent(() => import('./routes/schema/schema.js'), 'SchemaPage'),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/briefing',
    component: lazyRouteComponent(() => import('./routes/briefing/briefing.js'), 'BriefingPage'),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/extensions',
    component: lazyRouteComponent(() => import('./routes/extensions/list.js'), 'ExtensionsPage'),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/extensions/new/$registration',
    component: lazyRouteComponent(
      () => import('./routes/extensions/setup.js'),
      'ExtensionInstallPage',
    ),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/extensions/$id',
    component: lazyRouteComponent(() => import('./routes/extensions/detail.js'), 'ExtensionPage'),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/extensions/$id/upgrade',
    component: lazyRouteComponent(
      () => import('./routes/extensions/setup.js'),
      'ExtensionUpgradePage',
    ),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/extensions/$id/reconnect',
    component: lazyRouteComponent(
      () => import('./routes/extensions/setup.js'),
      'ExtensionReconnectPage',
    ),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/extensions/$id/bindings',
    component: lazyRouteComponent(
      () => import('./routes/extensions/setup.js'),
      'ExtensionBindingsPage',
    ),
  }),
  agentsRoute.addChildren([
    createRoute({
      getParentRoute: () => agentsRoute,
      path: '/',
      component: lazyRouteComponent(() => import('./routes/agents/list.js'), 'AgentsPage'),
    }),
    createRoute({
      getParentRoute: () => agentsRoute,
      path: '$id',
      validateSearch: validateAgentSearch,
      component: lazyRouteComponent(() => import('./routes/agents/page.js'), 'AgentPage'),
    }),
  ]),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/automations',
    validateSearch: validateAutomationsSearch,
    component: lazyRouteComponent(() => import('./routes/automations/page.js'), 'AutomationsPage'),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/automations/$id',
    validateSearch: validateAutomationSearch,
    component: lazyRouteComponent(
      () => import('./routes/automations/one-page.js'),
      'AutomationPage',
    ),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/automations/decide/$requestId',
    validateSearch: (
      input: Record<string, unknown>,
    ): { kind?: 'job' | 'voice' | 'build'; proposal?: string } => ({
      ...(input.kind === 'job' || input.kind === 'voice' || input.kind === 'build'
        ? { kind: input.kind }
        : {}),
      ...(typeof input.proposal === 'string' ? { proposal: input.proposal } : {}),
    }),
    component: lazyRouteComponent(
      () => import('./routes/automations/setup.js'),
      'AutomationDecisionPage',
    ),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/review/questions/$id',
    component: lazyRouteComponent(() => import('./routes/review/question-page.js'), 'QuestionPage'),
  }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/voice-agents/$id',
    validateSearch: (input: Record<string, unknown>): { proposal?: string } => ({
      ...(typeof input.proposal === 'string' && /^[a-f0-9-]{36}$/i.test(input.proposal)
        ? { proposal: input.proposal }
        : {}),
    }),
    component: lazyRouteComponent(() => import('./routes/voice-agents/page.js'), 'VoiceAgentPage'),
  }),
  jobsRoute.addChildren([
    createRoute({
      getParentRoute: () => jobsRoute,
      path: '$jobId',
      component: lazyRouteComponent(() => import('./routes/jobs/detail.js'), 'JobPage'),
    }),
    createRoute({
      getParentRoute: () => jobsRoute,
      path: 'drafts/$draftId',
      component: lazyRouteComponent(
        () => import('./routes/jobs/draft-review.js'),
        'JobDraftReviewPage',
      ),
    }),
    createRoute({
      getParentRoute: () => jobsRoute,
      path: 'plans/$planId',
      validateSearch: (
        search: Record<string, unknown>,
      ): { bulkReview?: string; version?: string } => {
        const uuid = jobPrepareInput.shape.expectedVersionId;
        const review = uuid.safeParse(search.bulkReview);
        const version = uuid.safeParse(search.version);
        return {
          bulkReview: review.success ? review.data : undefined,
          version: version.success ? version.data : undefined,
        };
      },
      component: lazyRouteComponent(() => import('./routes/jobs/plan.js'), 'JobPlanPage'),
    }),
  ]),
  chatRoute.addChildren([
    createRoute({
      getParentRoute: () => chatRoute,
      path: '/',
      validateSearch: validateChatsSearch,
      component: lazyRouteComponent(() => import('./routes/agent/chat.js'), 'ChatsPage'),
    }),
    createRoute({
      getParentRoute: () => chatRoute,
      path: '$id',
      validateSearch: (search: Record<string, unknown>) => ({
        ...(typeof search.dashboard === 'string' ? { dashboard: search.dashboard } : {}),
        ...(typeof search.dashboardRevision === 'string'
          ? { dashboardRevision: search.dashboardRevision }
          : {}),
      }),
      component: lazyRouteComponent(() => import('./routes/agent/chat.js'), 'ChatPage'),
    }),
  ]),
  dashboardsRoute.addChildren([
    createRoute({
      getParentRoute: () => dashboardsRoute,
      path: '/',
      component: lazyRouteComponent(() => import('./routes/dashboards/pages.js'), 'DashboardsPage'),
    }),
    createRoute({
      getParentRoute: () => dashboardsRoute,
      path: '$id',
      component: lazyRouteComponent(() => import('./routes/dashboards/pages.js'), 'DashboardPage'),
    }),
  ]),
  pagesRoute.addChildren([
    createRoute({
      getParentRoute: () => pagesRoute,
      path: '/',
      component: lazyRouteComponent(() => import('./routes/pages/pages.js'), 'PagesPage'),
    }),
    createRoute({
      getParentRoute: () => pagesRoute,
      path: '$id',
      component: lazyRouteComponent(() => import('./routes/pages/page.js'), 'PagePage'),
    }),
    createRoute({
      getParentRoute: () => pagesRoute,
      path: '$id/view',
      component: lazyRouteComponent(() => import('./routes/pages/view.js'), 'PageViewPage'),
    }),
  ]),
  createRoute({
    getParentRoute: () => rootRoute,
    path: '/settings',
    component: lazyRouteComponent(() => import('./accounts/settings.js'), 'SettingsPage'),
  }),
]);
/**
 * In accounts mode a workspace's pages live under `/app/w/<slug>/`; in key
 * mode under `/app/`. Set once, here or by `enterWorkspace`: switching
 * workspaces is a full page load.
 */
const workspacePath = /^\/app(\/(?:staff\/)?w\/([^/]+))/.exec(window.location.pathname);
let workspaceSlug = workspacePath?.[2];
// Account settings have one public URL across workspaces. All other
// workspace routes keep their /w/<slug> prefix in the address bar.
const workspaceRewrite = (prefix: string): LocationRewrite => ({
  input: ({ url }) => {
    if (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`))
      url.pathname = url.pathname.slice(prefix.length) || '/';
  },
  output: ({ url }) => {
    if (url.pathname !== '/account') url.pathname = `${prefix}${url.pathname}`;
  },
});
const router = createRouter({
  routeTree,
  defaultPreload: 'intent',
  basepath: '/app',
  ...(workspacePath?.[1] && { rewrite: workspaceRewrite(workspacePath[1]) }),
});
// Fetch the first page's code now, alongside the session and workspace
// requests, rather than after them. A failure here only means the router
// fetches it again when the page renders.
for (const route of router.getMatchedRoutes(router.latestLocation.pathname)[0])
  void router.loadRouteChunk(route)?.catch(() => {});
/** Opens a workspace from an address that names none, without loading the page again. */
function enterWorkspace(slug: string) {
  workspaceSlug = slug;
  window.history.replaceState(null, '', workspaceHref(slug));
  router.update({ ...router.options, rewrite: workspaceRewrite(`/w/${slug}`) });
}
declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
/** Key mode: today's app, signed in with a personal API key. */
function KeyApp() {
  const { t, i18n } = useLingui();
  const { apply } = useUiLanguage();
  const [session, setSession] = useState<Session | null>(null),
    [loading, setLoading] = useState(true),
    [error, setError] = useState<EntryFailure | null>(null);
  const [client, setClient] = useState(newQueryClient);
  useEffect(() => {
    const controller = new AbortController();
    void retryRead((signal) => api.me(signal), controller.signal)
      .then(async (s) => {
        await apply(keyLanguage());
        if (!controller.signal.aborted) {
          setSession(s);
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted && e.status !== 401)
          setError({ error: e, message: entryMessages.session });
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [apply]);
  useEffect(() => {
    async function expired() {
      void client.cancelQueries();
      clearDrafts(client);
      client.clear();
      resetSessionTransport();
      setSession(null);
      try {
        await apply();
      } catch (e) {
        setError({ error: e as Error, message: entryMessages.session });
      }
      setLoading(false);
    }
    window.addEventListener('retainer:unauthorized', expired);
    return () => window.removeEventListener('retainer:unauthorized', expired);
  }, [client, apply]);
  async function activate(next: Session) {
    setError(null);
    void client.cancelQueries();
    clearDrafts(client);
    client.clear();
    setClient(newQueryClient());
    try {
      await apply(keyLanguage());
    } catch (e) {
      setError({ error: e as Error, message: entryMessages.session });
    }
    setSession(next);
    resetSessionTransport();
    if (window.location.pathname === '/app/sign-in') window.history.replaceState(null, '', '/app/');
  }
  const signOut = () => {
    void api
      .signOut()
      .then(async () => {
        await client.cancelQueries();
        clearDrafts(client);
        client.clear();
        resetSessionTransport();
        setSession(null);
        await apply();
        window.history.replaceState(null, '', '/app/sign-in');
      })
      .catch((e) => setError({ error: e, message: entryMessages.signOut }));
  };
  if (loading) return <Splash label={t`Checking session…`} />;
  if (window.location.pathname === CONNECT_CALLBACK)
    return (
      <Suspense fallback={<Splash label={t`Connecting…`} />}>
        <LazyConnectCallback {...(session ? { session } : {})} />
      </Suspense>
    );
  return (
    <>
      {error ? <Notice error>{entryFailure(i18n, error)}</Notice> : null}
      {session ? (
        <QueryClientProvider client={client}>
          <AuthContext.Provider value={{ session, signOut }}>
            <RouterProvider router={router} />
          </AuthContext.Provider>
        </QueryClientProvider>
      ) : (
        <SignIn onSession={activate} />
      )}
    </>
  );
}
const newQueryClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: {
        retry: (failures, error) => failures < 1 && isTransientReadError(error),
        staleTime: 10_000,
        refetchOnWindowFocus: 'always',
      },
    },
  });

/**
 * Accounts mode, inside one workspace: the person's session in it, with the
 * same app as key mode. A role removed mid-visit shows at the next request.
 */
function AccountWorkspaceApp({ state }: { state: AccountState }) {
  const { t, i18n } = useLingui();

  const [session, setSession] = useState<Session | null>(null),
    [lost, setLost] = useState(false),
    [error, setError] = useState<EntryFailure | null>(null);
  const [client] = useState(newQueryClient);
  useEffect(() => {
    const controller = new AbortController();
    // Account membership already identifies the workspace. Layout reuses this
    // request after the session resolves, even if the schema is still in flight.
    const schema = workspaceSchemaQuery(client, state.workspace.id);
    void client.prefetchQuery(schema);
    retryRead((signal) => api.me(signal), controller.signal)
      .then((s) => {
        if (!controller.signal.aborted) setSession(s);
      })
      .catch((e: Error & { status?: number }) => {
        if (controller.signal.aborted) return;
        void client.cancelQueries({ queryKey: schema.queryKey, exact: true });
        if (e.status === 404) setLost(true);
        else if (e.status !== 401) setError({ error: e, message: entryMessages.openWorkspace });
      });
    // A session that ended starts the app again, at the sign-in screen.
    const expired = () => window.location.reload();
    const staffLost = () => {
      void client.cancelQueries();
      clearDrafts(client);
      client.clear();
      setLost(true);
    };
    window.addEventListener('retainer:unauthorized', expired);
    if (state.staff) window.addEventListener('retainer:platform-access-lost', staffLost);
    return () => {
      controller.abort();
      void client.cancelQueries({ queryKey: schema.queryKey, exact: true });
      window.removeEventListener('retainer:unauthorized', expired);
      window.removeEventListener('retainer:platform-access-lost', staffLost);
    };
  }, [client, state.workspace.id, state.staff]);
  if (lost && state.staff) return <StaffAccessUnavailable />;
  if (lost) return <LazyNoAccess account={state.account} />;
  if (!session && !error) return <Splash label={t`Opening ${isolate(state.workspace.name)}…`} />;
  if (!session)
    return (
      <Page title="Retainer">
        <Notice error>{error ? entryFailure(i18n, error) : null}</Notice>
      </Page>
    );
  return (
    <QueryClientProvider client={client}>
      <AccountContext.Provider value={state}>
        {error ? <Notice error>{entryFailure(i18n, error)}</Notice> : null}
        <AuthContext.Provider
          value={{
            session,
            signOut: () =>
              void signOutOfAccount().catch((e: Error) =>
                setError({ error: e, message: entryMessages.signOut }),
              ),
          }}
        >
          <RouterProvider router={router} />
        </AuthContext.Provider>
      </AccountContext.Provider>
    </QueryClientProvider>
  );
}

const screens = () => loadModule('account-screens', () => import('./accounts/screens.js'));
const LazySignIn = lazy(() => screens().then((m) => ({ default: m.AccountSignIn })));
const LazyFirstRun = lazy(() => screens().then((m) => ({ default: m.FirstRun })));
const LazyInvite = lazy(() => screens().then((m) => ({ default: m.InvitePage })));
const LazyNoAccess = lazy(() => screens().then((m) => ({ default: m.NoAccess })));
const oauth = () => loadModule('oauth', () => import('./accounts/oauth.js'));
const LazyOAuthContinue = lazy(() => oauth().then((m) => ({ default: m.OAuthContinue })));
const LazyOAuthConsent = lazy(() => oauth().then((m) => ({ default: m.OAuthConsent })));
/** Where an extension's OAuth provider sends a member back (Tamloot connect spec 6.1). */
const CONNECT_CALLBACK = '/app/connect/callback';
const LazyConnectCallback = lazy(() =>
  loadModule('connect-callback', () => import('./routes/extensions/callback.js')).then((m) => ({
    default: m.ConnectCallback,
  })),
);
const LazyCliApproval = lazy(() =>
  loadModule('cli-approval', () => import('./accounts/cli-approval.js')).then((m) => ({
    default: m.CliApprovalPage,
  })),
);
const WORKSPACE_REVIEW_PATH =
  /^\/app(?:\/staff)?(\/(?:builds|record-actions|deletion-requests)\/([0-9a-f-]{36})\/[0-9a-f-]{36}(?:\/merge\/[0-9a-f-]{36})?)\/?$/i;
const CLI_APPROVAL_PATH = /^\/app\/cli\/approve\/([0-9a-f-]{36})$/i;
const LazyYourAccount = lazy(() =>
  loadModule('WorkspaceAccountPage', () => import('./accounts/your-account.js')).then((m) => ({
    default: m.YourAccount,
  })),
);

const LazyStaffDirectory = lazy(() =>
  loadModule('staff-directory', () => import('./accounts/platform-admin.js')).then((m) => ({
    default: m.StaffDirectory,
  })),
);

function StaffWorkspaceBanner({
  organization,
  workspace,
}: {
  organization: string;
  workspace: string;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-border bg-muted px-4 py-2 text-sm">
      <strong className="min-w-0 wrap-anywhere">
        <Trans>
          Managing <bdi dir="auto">{organization}</bdi> / <bdi dir="auto">{workspace}</bdi>
        </Trans>
      </strong>
      <a className="underline" href={staffDirectoryHref}>
        <Trans>Back to workspaces</Trans>
      </a>
    </div>
  );
}

function StaffAccessUnavailable() {
  const { t } = useLingui();
  return (
    <Page title={t`Staff workspace access is unavailable`}>
      <a className="underline" href={staffDirectoryHref}>
        <Trans>Back to workspaces</Trans>
      </a>
    </Page>
  );
}

function ResolveStaffReview({ id, path }: { id: string; path: string }) {
  const { t } = useLingui();
  const result = useQuery({
    queryKey: ['staff-review', id],
    queryFn: () => accountApi.staffWorkspace(id),
    retry: false,
  });
  useEffect(() => {
    if (result.data)
      window.location.replace(
        staffWorkspaceHref(result.data.workspace.slug, path) + window.location.search,
      );
  }, [result.data, path]);
  if (result.error) return <StaffAccessUnavailable />;
  return <Splash label={t`Opening workspace…`} />;
}

function StaffWorkspaceApp({ account, slug }: { account: Account; slug: string }) {
  const { t } = useLingui();
  const result = useQuery({
    queryKey: ['staff-entry', slug],
    queryFn: () => accountApi.enterStaffWorkspace(slug),
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  if (result.error) return <StaffAccessUnavailable />;
  if (!result.data) return <Splash label={t`Opening workspace…`} />;
  const { workspace, grantId } = result.data;
  openWorkspace(workspace.id, grantId);
  return (
    <AccountWorkspaceApp
      state={{
        account,
        workspace: { id: workspace.id, slug: workspace.slug, name: workspace.name, role: 'admin' },
        organization: { id: workspace.organizationId, name: workspace.organizationName },
        staff: true,
      }}
    />
  );
}

/** Which screen a signed-in person sees at this address (accounts spec 5). */
function AccountsApp({ account }: { account: Account }) {
  const path = window.location.pathname;
  const cliApproval = CLI_APPROVAL_PATH.exec(path)?.[1];
  if (cliApproval) return <LazyCliApproval id={cliApproval} account={account} />;
  const invite = /^\/app\/invite\/([^/]+)/.exec(path)?.[1];
  if (invite) return <LazyInvite token={invite} account={account} />;
  // Connecting an app over OAuth (accounts spec 4.7).
  if (path === '/app/oauth/sign-in') return <LazyOAuthContinue />;
  if (path === '/app/oauth/consent') return <LazyOAuthConsent account={account} />;
  if (path === CONNECT_CALLBACK) return <LazyConnectCallback account={account} />;
  if (!workspaceSlug && (path === '/app/account' || path === '/app/account/'))
    return <LazyYourAccount account={account} />;
  const reachable = allWorkspaces(account);
  const review = WORKSPACE_REVIEW_PATH.exec(path);
  if (path.startsWith('/app/staff/')) {
    if (!account.platformAdmin)
      return path === staffDirectoryHref ? (
        <LazyNoAccess account={account} />
      ) : (
        <StaffAccessUnavailable />
      );
    if (review?.[1] && review[2]) return <ResolveStaffReview id={review[2]} path={review[1]} />;
    if (workspaceSlug) return <StaffWorkspaceApp account={account} slug={workspaceSlug} />;
    if (path === staffDirectoryHref || path === `${staffDirectoryHref}/`)
      return <LazyStaffDirectory account={account} />;
    return <StaffAccessUnavailable />;
  }
  if (review) {
    const destination = reachable.find(({ workspace }) => workspace.id === review[2]);
    if (!destination) return <LazyNoAccess account={account} />;
    window.location.replace(workspaceHref(destination.workspace.slug, review[1]));
    return null;
  }
  if (!workspaceSlug) {
    const last = lastWorkspace();
    const next = reachable.find(({ workspace }) => workspace.slug === last) ?? reachable[0];
    if (next) enterWorkspace(next.workspace.slug);
  }
  if (workspaceSlug) {
    const here = reachable.find(({ workspace }) => workspace.slug === workspaceSlug);
    if (!here) return <LazyNoAccess account={account} />;
    rememberWorkspace(here.workspace.slug);
    openWorkspace(here.workspace.id);
    return <AccountWorkspaceApp state={{ account, ...here }} />;
  }
  if (account.platformAdmin) {
    window.location.replace(staffDirectoryHref);
    return null;
  }
  return account.hostedOnboarding ? (
    <LazyHostedFirstRun account={account} />
  ) : (
    <LazyFirstRun account={account} />
  );
}

type Boot =
  | { mode: 'loading' }
  | { mode: 'key' }
  | { mode: 'signed-out' }
  | { mode: 'account'; account: Account }
  | { mode: 'error'; message: string };

/**
 * Starts in the mode the server runs in: `/account` answers 404 in key mode,
 * 401 to a person who is signed out, and the person otherwise.
 */
function App() {
  const { t } = useLingui();
  const { apply } = useUiLanguage();
  const [boot, setBoot] = useState<Boot>({ mode: 'loading' });
  // For the account screens outside a workspace; a workspace brings its own.
  const [accountClient] = useState(newQueryClient);
  useEffect(watchTheme, []);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const failed = (e: Error) => {
      if (!signal.aborted) setBoot({ mode: 'error', message: e.message });
    };
    retryRead(accountApi.me, signal)
      .then(
        async (account) => {
          await apply(account.user.uiLanguage);
          if (signal.aborted) return;
          setBoot({ mode: 'account', account });
          // Not awaited: a failed refresh only means the next load tries again.
          void refreshSession().catch(() => {});
        },
        (e: Error) => {
          if (signal.aborted) return;
          const status = e instanceof RetainerApiError ? e.status : undefined;
          if (status === 404) setBoot({ mode: 'key' });
          else if (status === 401) setBoot({ mode: 'signed-out' });
          else failed(e);
        },
      )
      .catch(failed);
    return () => controller.abort();
  }, [apply]);
  const loading = <Splash label={t`Checking session…`} />;
  if (boot.mode === 'loading') return loading;
  if (boot.mode === 'key')
    return window.location.pathname.startsWith('/app/staff/') ? (
      <StaffAccessUnavailable />
    ) : (
      <KeyApp />
    );
  if (boot.mode === 'error')
    return (
      <Page title="Retainer">
        <Notice error>{t`Couldn’t reach Retainer. Reload to try again.`}</Notice>
      </Page>
    );
  return (
    <QueryClientProvider client={accountClient}>
      <Suspense fallback={loading}>
        {boot.mode === 'signed-out' && window.location.pathname === CONNECT_CALLBACK ? (
          // Never signs in here: the code would be posted by whoever signs in.
          <LazyConnectCallback />
        ) : boot.mode === 'signed-out' ? (
          // Connecting an app keeps its whole address, signed parameters and
          // all, but not the error of a sign-in that failed.
          <LazySignIn
            {...(window.location.pathname.startsWith('/app/oauth/') ||
            window.location.pathname.startsWith('/app/staff/') ||
            CLI_APPROVAL_PATH.test(window.location.pathname) ||
            WORKSPACE_REVIEW_PATH.test(window.location.pathname)
              ? { returnTo: window.location.pathname + withoutSignInError(window.location.search) }
              : {})}
          />
        ) : (
          <AccountsApp account={boot.account} />
        )}
      </Suspense>
    </QueryClientProvider>
  );
}

/** A voice agent's public web link needs no session (voice agents spec §9). */
const publicCall = /^\/app\/call\/([A-Za-z0-9]{16,64})\/?$/.exec(window.location.pathname)?.[1];
const PublicCall = lazy(() =>
  import('./routes/voice-agents/public-call.js').then((m) => ({ default: m.PublicCall })),
);

function PublicLoading() {
  const { t } = useLingui();
  return <Splash label={t`Loading…`} />;
}

function LanguageUnavailable() {
  const { t } = useLingui();
  const { languageUnavailable } = useUiLanguage();
  if (!languageUnavailable) return null;
  return (
    <div className="fixed inset-x-3 bottom-3 z-70 mx-auto max-w-xl">
      <Notice error>{t`Couldn’t load your language. Reload to try again.`}</Notice>
    </div>
  );
}

const container = document.getElementById('root');
function renderApp(locale: UiLocale, languageUnavailable = false) {
  if (!container) return;
  createRoot(container).render(
    <StrictMode>
      <UiLanguageProvider initialLocale={locale} initialLanguageUnavailable={languageUnavailable}>
        <UpdatingBanner />
        <LanguageUnavailable />
        <AppErrorBoundary>
          {publicCall ? (
            <Suspense fallback={<PublicLoading />}>
              <PublicCall slug={publicCall} />
            </Suspense>
          ) : (
            <App />
          )}
        </AppErrorBoundary>
      </UiLanguageProvider>
    </StrictMode>,
  );
}

const initialLocale = resolveLocale();
void loadUiLocale(initialLocale).then(
  () => renderApp(initialLocale),
  () => renderApp('en', true),
);
