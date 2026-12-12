import * as DialogPrimitive from '@radix-ui/react-dialog';
import type { ExtensionAppLink, SidebarIcon } from '@retainer/extension';
import { Link } from '@tanstack/react-router';
import { ChevronRight, ExternalLink } from 'lucide-react';
import {
  type ComponentProps,
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import UseAnimations, { type Animation, type EventProps } from 'react-useanimations';
import activityAnimation from 'react-useanimations/lib/activity';
import barChartAnimation from 'react-useanimations/lib/barChart';
import bookmarkAnimation from 'react-useanimations/lib/bookmark';
import bookOpenAnimation from 'react-useanimations/lib/bookOpen';
import boxAnimation from 'react-useanimations/lib/box';
import briefcaseAnimation from 'react-useanimations/lib/briefcase';
import calendarAnimation from 'react-useanimations/lib/calendar';
import checkCircleAnimation from 'react-useanimations/lib/checkCircle';
import chevronDownAnimation from 'react-useanimations/lib/chevronDown';
import chevronsUpAnimation from 'react-useanimations/lib/chevronsUp';
import clipboardAnimation from 'react-useanimations/lib/clipboard';
import clockAnimation from 'react-useanimations/lib/clock';
import commandAnimation from 'react-useanimations/lib/command';
import databaseAnimation from 'react-useanimations/lib/database';
import discAnimation from 'react-useanimations/lib/disc';
import editAnimation from 'react-useanimations/lib/edit';
import fileTextAnimation from 'react-useanimations/lib/fileText';
import folderAnimation from 'react-useanimations/lib/folder';
import workflowAnimation from 'react-useanimations/lib/gitBranch';
import headphonesAnimation from 'react-useanimations/lib/headphones';
import homeAnimation from 'react-useanimations/lib/home';
import inboxAnimation from 'react-useanimations/lib/inbox';
import workspaceAnimation from 'react-useanimations/lib/layers';
import dashboardAnimation from 'react-useanimations/lib/layout';
import link2Animation from 'react-useanimations/lib/link2';
import logOutAnimation from 'react-useanimations/lib/logOut';
import mailAnimation from 'react-useanimations/lib/mail';
import mapPinAnimation from 'react-useanimations/lib/mapPin';
import chatAnimation from 'react-useanimations/lib/messageCircle';
import messageSquareAnimation from 'react-useanimations/lib/messageSquare';
import monitorAnimation from 'react-useanimations/lib/monitor';
import packageAnimation from 'react-useanimations/lib/package';
import phoneAnimation from 'react-useanimations/lib/phone';
import plusCircleAnimation from 'react-useanimations/lib/plusCircle';
import settingsAnimation from 'react-useanimations/lib/settings';
import sidebarAnimation from 'react-useanimations/lib/sidebar';
import userAnimation from 'react-useanimations/lib/user';
import usersAnimation from 'react-useanimations/lib/users';
import xSquareAnimation from 'react-useanimations/lib/xSquare';
import zoomInAnimation from 'react-useanimations/lib/zoomIn';
import { BrandMark } from './brand.js';
import { type CategoryColor, objectColor } from './colors.js';
import { cn, NavigationContext, ShortcutKeys } from './core.js';
import {
  HELP_SHORTCUT,
  hasShortcutLayer,
  isPageKey,
  matchesModifier,
  SEARCH_SHORTCUT,
  SIDEBAR_SHORTCUT,
} from './keyboard.js';
import {
  Menu,
  MenuAction,
  MenuChoice,
  MenuChoices,
  MenuHeading,
  MenuLink,
  MenuSeparator,
  MenuSteps,
} from './menu.js';
import { type ObjectIconName, objectIconName } from './object-icons.js';
import { Popover } from './popover.js';
import { type ShortcutPage, ShortcutPageContext } from './shortcut-page.js';
import { matchesThemeShortcut, ShortcutsDialog, THEME_SHORTCUT } from './shortcuts.js';
import { cycleTheme, setTheme, themeOptions, useTheme } from './theme.js';
import { ActionTooltip } from './tooltip.js';
import {
  nextViewLevel,
  VIEW_LABELS,
  VIEW_LEVELS,
  VIEW_SHORTCUT,
  type ViewLevel,
} from './view-level.js';

/** The md breakpoint, where the desktop sidebar takes over from the drawer. */
const DESKTOP_QUERY = '(min-width: 48rem)';
const COLLAPSED_KEY = 'retainer:sidebar:collapsed';
const WIDTH_KEY = 'retainer:sidebar:width';
const MIN_WIDTH = 192;
const DEFAULT_WIDTH = 240;
const MAX_WIDTH = 400;
const clampWidth = (width: number) => Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(width)));

export { objectIcon } from './object-icons.js';

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase())
    .join('') || '?';

function readCollapsed() {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

type ShellObject = { name: string; label: string; class: 'entity' | 'event' };
type ShellProps = {
  workspace: string;
  /** Stable workspace and actor identity for local preferences. */
  preferenceScope: string;
  /** Under the name: the role or key type. */
  user: { name: string; detail: string };
  /**
   * Accounts mode: the workspaces to switch between (each a full page load),
   * creating one and Your account.
   */
  accounts?: {
    workspaces: { id: string; name: string; href: string; current: boolean }[];
    onNewWorkspace?: () => void;
    manageHref?: string;
    email: string;
  };
  /** Entities are listed under Records, events under Events. */
  objects: ShellObject[];
  inboxCount?: number;
  routinesAvailable?: boolean;
  jobsAvailable?: boolean;
  /** The workspace agent's chat runs on this server (agent spec §6). */
  agentAvailable?: boolean;
  /** Apps installed in the workspace that people open signed in, each on its own site. */
  apps?: ShellApp[];
  /** The View control in the account menu: Standard, Developer or Agent. */
  viewLevel: ViewLevel;
  onViewLevelChange: (level: ViewLevel) => void;
  onSignOut: () => void;
  onSearch: (opener: HTMLElement | null) => void;
  searchAvailable?: boolean;
  /** The Record button and the panel it opens (recording spec §12). */
  recorder?: ShellRecorder | undefined;
  children: ReactNode;
};

export type ShellRecorder = {
  /** The recording state shown beside the Record label. */
  mark: 'recording' | 'busy' | 'failed' | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  panel: ReactNode;
};

export type ShellApp = Pick<ExtensionAppLink, 'installationId' | 'label' | 'icon' | 'url'>;
const APP_ICONS: Record<SidebarIcon, Animation> = {
  app: monitorAnimation,
  calendar: calendarAnimation,
  clock: clockAnimation,
  mail: mailAnimation,
  chart: barChartAnimation,
  file: fileTextAnimation,
  users: usersAnimation,
};

const OBJECT_ANIMATIONS: Record<ObjectIconName, Animation> = {
  Box: boxAnimation,
  BriefcaseBusiness: clipboardAnimation,
  Building2: briefcaseAnimation,
  CalendarDays: calendarAnimation,
  CircleCheck: checkCircleAnimation,
  Eye: mapPinAnimation,
  FileSignature: editAnimation,
  FileText: fileTextAnimation,
  FolderKanban: folderAnimation,
  Handshake: link2Animation,
  House: homeAnimation,
  MessageSquareDot: phoneAnimation,
  MessageSquareMore: usersAnimation,
  MessageSquareQuote: messageSquareAnimation,
  MessageSquareText: mailAnimation,
  MessagesSquare: chatAnimation,
  SquarePen: editAnimation,
  UserRound: userAnimation,
};

/** The drawer's opener lives in the page header, outside this file. */
function navigationButton() {
  return document.querySelector<HTMLElement>('button[aria-label="Open navigation"]');
}

export function Shell({ children, searchAvailable = true, ...props }: ShellProps) {
  const [collapsed, setCollapsed] = useState(readCollapsed),
    [drawer, setDrawer] = useState(false);
  const [shortcutPages, setShortcutPages] = useState<ShortcutPage[]>();
  const shortcutSources = useRef(new Set<() => ShortcutPage | undefined>());
  const shortcutOpener = useRef<HTMLElement | null>(null);
  const registerShortcuts = useCallback((read: () => ShortcutPage | undefined) => {
    shortcutSources.current.add(read);
    return () => {
      shortcutSources.current.delete(read);
    };
  }, []);
  const openShortcuts = useCallback((opener: HTMLElement | null) => {
    shortcutOpener.current = opener;
    const sheet = !!document.querySelector('[data-shortcut-sheet]');
    const groups = new Map<string, ShortcutPage>();
    for (const read of shortcutSources.current) {
      const page = read();
      if (!page?.entries.length || !!page.sheet !== sheet) continue;
      const entries = [...(groups.get(page.label)?.entries ?? []), ...page.entries];
      groups.set(page.label, {
        ...page,
        entries: [...new Map(entries.map((entry) => [entry[0], entry])).values()],
      });
    }
    setShortcutPages([...groups.values()]);
  }, []);
  const drawerClose = useRef<HTMLButtonElement>(null);
  const favoritesKey = `retainer:sidebar:favorites:${props.preferenceScope}`;
  const [favorites, setFavorites] = useState<string[]>(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(favoritesKey) ?? '[]');
      return Array.isArray(saved)
        ? [...new Set(saved.filter((name) => typeof name === 'string'))]
        : [];
    } catch {
      return [];
    }
  });

  function toggleFavorite(name: string) {
    const next = favorites.includes(name)
      ? favorites.filter((favorite) => favorite !== name)
      : [...favorites, name];
    setFavorites(next);
    try {
      localStorage.setItem(favoritesKey, JSON.stringify(next));
    } catch {
      /* Favorites still work for this visit. */
    }
  }
  const toggle = () => setCollapsed((c) => !c);
  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSED_KEY, collapsed ? '1' : '0');
    } catch {
      /* Collapse still works for this visit. */
    }
  }, [collapsed]);
  useEffect(() => {
    function key(e: KeyboardEvent) {
      const help = e.key === HELP_SHORTCUT && !e.repeat && isPageKey(e);
      const theme = matchesThemeShortcut(e);
      const sidebar = matchesModifier(e, '\\');
      // Match the key before looking for open layers, so typing doesn't scan the page.
      if (!(help || theme || sidebar) || hasShortcutLayer('[data-shortcut-sheet]')) return;
      if (help) {
        e.preventDefault();
        openShortcuts(e.target instanceof HTMLElement ? e.target : null);
      } else if (theme) {
        e.preventDefault();
        cycleTheme();
      } else if (window.matchMedia(DESKTOP_QUERY).matches) {
        e.preventDefault();
        setCollapsed((c) => !c);
      }
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [openShortcuts]);
  useEffect(() => {
    if (!drawer) return;
    // Match the md breakpoint where the desktop sidebar takes over.
    const desktop = window.matchMedia(DESKTOP_QUERY);
    const dismiss = () => {
      if (desktop.matches) setDrawer(false);
    };
    desktop.addEventListener('change', dismiss);
    dismiss();
    return () => desktop.removeEventListener('change', dismiss);
  }, [drawer]);
  return (
    <NavigationContext.Provider value={true}>
      <DialogPrimitive.Root open={drawer} onOpenChange={setDrawer}>
        <div className="flex min-h-dvh bg-frame text-foreground md:[--workspace-bottom-inset:0.5rem] md:[--workspace-footer-height:4rem]">
          <DesktopSidebar collapsed={collapsed}>
            <Sidebar
              {...props}
              favorites={favorites}
              onToggleFavorite={toggleFavorite}
              onShortcuts={openShortcuts}
              searchAvailable={searchAvailable}
              collapsed={collapsed}
              onToggle={toggle}
            />
          </DesktopSidebar>
          <DialogPrimitive.Portal>
            <DialogPrimitive.Overlay
              className="fixed inset-0 z-40 bg-overlay md:hidden"
              onClick={() => setDrawer(false)}
            />
            <DialogPrimitive.Content
              className="fixed inset-y-0 left-0 z-50 flex w-64 max-w-[85vw] flex-col border-r border-border bg-sidebar shadow-xl md:hidden"
              onOpenAutoFocus={(event) => {
                event.preventDefault();
                drawerClose.current?.focus({ preventScroll: true });
              }}
              onCloseAutoFocus={(event) => {
                // Search or another dialog may already have taken focus.
                if (document.activeElement !== document.body) event.preventDefault();
              }}
            >
              <DialogPrimitive.Title className="sr-only">Navigation</DialogPrimitive.Title>
              <DialogPrimitive.Description className="sr-only">
                Navigate your workspace
              </DialogPrimitive.Description>
              <Sidebar
                {...props}
                favorites={favorites}
                onToggleFavorite={toggleFavorite}
                searchAvailable={searchAvailable}
                onShortcuts={() => {
                  setDrawer(false);
                  openShortcuts(navigationButton());
                }}
                collapsed={false}
                headerAction={
                  <SidebarItemIcon
                    icon={xSquareAnimation}
                    render={(icon, events) => (
                      <DialogPrimitive.Close
                        {...events}
                        ref={drawerClose}
                        aria-label="Close navigation"
                        className="flex size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        {icon}
                      </DialogPrimitive.Close>
                    )}
                  />
                }
                onNavigate={() => setDrawer(false)}
                onSearch={() => {
                  setDrawer(false);
                  props.onSearch(navigationButton());
                }}
              />
            </DialogPrimitive.Content>
          </DialogPrimitive.Portal>
          <main className="min-w-0 flex-1 bg-background md:mb-[var(--workspace-bottom-inset)] md:mr-2 md:overflow-clip md:rounded-b-xl md:rounded-tl-xl md:ring-1 md:ring-inset md:ring-border md:[--page-height:calc(100dvh-var(--workspace-bottom-inset))]">
            <ShortcutPageContext.Provider value={registerShortcuts}>
              {children}
            </ShortcutPageContext.Provider>
          </main>
        </div>
      </DialogPrimitive.Root>
      {shortcutPages ? (
        <ShortcutsDialog
          pages={shortcutPages}
          desktop={window.matchMedia(DESKTOP_QUERY).matches}
          searchAvailable={searchAvailable}
          onClose={() => setShortcutPages(undefined)}
          returnFocus={() => {
            const opener = shortcutOpener.current;
            if (opener?.isConnected) opener.focus({ preventScroll: true });
          }}
        />
      ) : null}
    </NavigationContext.Provider>
  );
}

function DesktopSidebar({ collapsed, children }: { collapsed: boolean; children: ReactNode }) {
  const id = useId();
  const [width, setWidth] = useState(() => {
    try {
      const saved = Number(localStorage.getItem(WIDTH_KEY));
      if (Number.isFinite(saved) && saved > 0) return clampWidth(saved);
    } catch {
      /* Storage can be unavailable. */
    }
    return DEFAULT_WIDTH;
  });
  const dragOffset = useRef(0);

  function saveWidth(value: number) {
    const next = clampWidth(value);
    setWidth(next);
    try {
      localStorage.setItem(WIDTH_KEY, String(next));
    } catch {
      /* Resizing still works for this visit. */
    }
  }

  return (
    <aside
      id={id}
      style={{ width: collapsed ? 52 : width }}
      className="sticky top-0 hidden h-dvh shrink-0 flex-col bg-sidebar transition-[width] duration-150 has-[[role=separator]:active]:duration-0 motion-reduce:transition-none md:flex"
    >
      {children}
      {collapsed ? null : (
        // biome-ignore lint/a11y/useSemanticElements: a keyboard-adjustable splitter has no native element.
        <div
          role="separator"
          aria-label="Resize sidebar"
          aria-orientation="vertical"
          aria-controls={id}
          aria-valuemin={MIN_WIDTH}
          aria-valuemax={MAX_WIDTH}
          aria-valuenow={width}
          aria-valuetext={`${width} pixels`}
          tabIndex={0}
          title="Resize sidebar"
          className="absolute inset-y-0 right-0 z-10 w-2 cursor-col-resize touch-none select-none border-r-2 border-transparent hover:border-accent focus-visible:border-accent focus-visible:outline-none active:border-accent"
          onPointerDown={(e) => {
            if (e.button !== 0 || !e.isPrimary) return;
            dragOffset.current = width - e.clientX;
            e.currentTarget.setPointerCapture(e.pointerId);
            e.preventDefault();
            e.currentTarget.focus();
          }}
          onPointerMove={(e) => {
            if (e.isPrimary && e.currentTarget.hasPointerCapture(e.pointerId))
              setWidth(clampWidth(e.clientX + dragOffset.current));
          }}
          onPointerUp={(e) => {
            if (e.isPrimary && e.currentTarget.hasPointerCapture(e.pointerId))
              saveWidth(e.clientX + dragOffset.current);
          }}
          onPointerCancel={(e) => {
            if (e.isPrimary) saveWidth(width);
          }}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
            e.preventDefault();
            saveWidth(width + (e.key === 'ArrowRight' ? 16 : -16));
          }}
        />
      )}
    </aside>
  );
}

function Sidebar({
  onShortcuts,
  searchAvailable,
  workspace,
  user,
  accounts,
  objects,
  favorites,
  onToggleFavorite,
  inboxCount,
  routinesAvailable,
  jobsAvailable,
  agentAvailable,
  apps,
  viewLevel,
  onViewLevelChange,
  onSignOut,
  onSearch,
  recorder,
  collapsed,
  onToggle,
  headerAction,
  onNavigate,
}: Omit<ShellProps, 'children' | 'preferenceScope'> & {
  favorites: string[];
  onToggleFavorite: (name: string) => void;
  onShortcuts: (opener: HTMLElement | null) => void;
  searchAvailable: boolean;
  collapsed: boolean;
  onToggle?: () => void;
  headerAction?: ReactNode;
  onNavigate?: () => void;
}) {
  const theme = useTheme();
  const accountButton = useRef<HTMLButtonElement>(null);
  const toggleLabel = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
  const favoriteObjects = favorites
    .map((name) => objects.find((object) => object.name === name))
    .filter((object) => object !== undefined);
  const recordSections = [
    {
      label: 'Records',
      icon: folderAnimation,
      entries: objects.filter((object) => object.class === 'entity'),
    },
    {
      label: 'Events',
      icon: activityAnimation,
      entries: objects.filter((object) => object.class === 'event'),
    },
  ].filter((section) => section.entries.length);
  return (
    <>
      <div
        className={cn(
          'flex h-12 shrink-0 items-center gap-2',
          collapsed ? 'justify-center' : 'px-3',
        )}
      >
        {collapsed ? null : accounts &&
          (accounts.workspaces.length > 1 || accounts.onNewWorkspace) ? (
          <Menu
            label="Workspaces"
            trigger={
              <SidebarIconButton
                icon={chevronsUpAnimation}
                size={14}
                aria-label={`Workspace: ${workspace}`}
                className="-ml-1 flex min-w-0 flex-1 items-center gap-2 rounded-md p-1 text-left hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
              >
                {(icon) => (
                  <>
                    <BrandMark className="h-6 w-6" />
                    <span className="min-w-0 flex-1 truncate text-sm font-semibold">
                      {workspace}
                    </span>
                    {icon}
                  </>
                )}
              </SidebarIconButton>
            }
          >
            <MenuChoices
              value={accounts.workspaces.find((w) => w.current)?.id ?? ''}
              onChange={(id) => {
                const next = accounts.workspaces.find((w) => w.id === id);
                if (next && !next.current) window.location.assign(next.href);
              }}
            >
              {accounts.workspaces.map((w) => (
                <MenuChoice key={w.id} value={w.id}>
                  {w.name}
                </MenuChoice>
              ))}
            </MenuChoices>
            {accounts.onNewWorkspace ? (
              <>
                <MenuSeparator />
                <SidebarMenuAction
                  icon={plusCircleAnimation}
                  onSelect={() => {
                    onNavigate?.();
                    accounts.onNewWorkspace?.();
                  }}
                >
                  New workspace
                </SidebarMenuAction>
              </>
            ) : null}
          </Menu>
        ) : (
          <>
            <BrandMark className="h-6 w-6" />
            <span className="min-w-0 flex-1 truncate text-sm font-semibold">{workspace}</span>
          </>
        )}
        {onToggle ? (
          <SidebarItemIcon
            icon={sidebarAnimation}
            render={(icon, events) => (
              <ActionTooltip label={toggleLabel} shortcut={SIDEBAR_SHORTCUT}>
                <button
                  {...events}
                  type="button"
                  onClick={onToggle}
                  aria-label={toggleLabel}
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground"
                >
                  {icon}
                </button>
              </ActionTooltip>
            )}
          />
        ) : null}
        {headerAction}
      </div>
      <nav
        aria-label="Main navigation"
        className={cn(
          'flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto overflow-x-hidden overscroll-contain p-2',
          // Keep the scrollbar clear of the desktop resize handle.
          !collapsed && 'md:mr-2 md:pr-0',
        )}
      >
        <SidebarItemIcon
          icon={zoomInAnimation}
          render={(icon, events) => (
            <ActionTooltip
              label={collapsed ? 'Search' : undefined}
              shortcut={searchAvailable ? SEARCH_SHORTCUT : undefined}
            >
              <button
                {...events}
                type="button"
                onClick={(event) => onSearch(event.currentTarget)}
                className={cn(navItem(collapsed), 'mb-2')}
              >
                {icon}
                <span className={collapsed ? 'sr-only' : 'flex-1 text-left'}>Search</span>
                {collapsed || !searchAvailable ? null : (
                  <span aria-hidden className="hidden md:inline">
                    <ShortcutKeys keys={SEARCH_SHORTCUT} />
                  </span>
                )}
              </button>
            </ActionTooltip>
          )}
        />
        <NavLink
          to="/"
          icon={homeAnimation}
          label="Home"
          collapsed={collapsed}
          exact
          onNavigate={onNavigate}
        />
        {agentAvailable ? (
          <NavLink
            to="/chat"
            icon={chatAnimation}
            label="Chat"
            collapsed={collapsed}
            onNavigate={onNavigate}
          />
        ) : null}
        <NavLink
          to="/calendar"
          icon={calendarAnimation}
          label="Calendar"
          collapsed={collapsed}
          onNavigate={onNavigate}
        />
        {agentAvailable ? (
          <NavLink
            to="/dashboards"
            icon={dashboardAnimation}
            label="Dashboards"
            collapsed={collapsed}
            onNavigate={onNavigate}
          />
        ) : null}
        <NavLink
          to="/review"
          icon={inboxAnimation}
          label="Review inbox"
          collapsed={collapsed}
          exact
          onNavigate={onNavigate}
        >
          {inboxCount ? (
            <span
              className={cn(
                'rounded-full bg-accent font-medium tabular-nums text-accent-foreground',
                collapsed
                  ? 'absolute right-1 top-1 h-2 w-2 overflow-hidden text-[0px]'
                  : 'ml-auto px-1.5 text-[11px] leading-4',
              )}
            >
              {inboxCount > 99 ? '99+' : inboxCount}
            </span>
          ) : null}
        </NavLink>
        {recorder ? <RecordButton recorder={recorder} collapsed={collapsed} /> : null}
        {favoriteObjects.length ? (
          <NavGroup label="Favorites" collapsed={collapsed}>
            {favoriteObjects.map((object) => (
              <ObjectLink
                key={object.name}
                object={object}
                collapsed={collapsed}
                onNavigate={onNavigate}
              />
            ))}
          </NavGroup>
        ) : null}
        {recordSections.map(({ label, icon, entries }, index) => (
          <NavDisclosure
            key={`${label}-${collapsed ? 'panel' : 'disclosure'}`}
            label={label}
            icon={icon}
            collapsed={collapsed}
            separated={index === 0}
            onNavigate={onNavigate}
          >
            {(navigate) => (
              <PinnableTypes
                label={label}
                objects={entries}
                favorites={favorites}
                onToggleFavorite={onToggleFavorite}
                onNavigate={navigate}
              />
            )}
          </NavDisclosure>
        ))}
        {apps?.length ? (
          <NavGroup label="Apps" collapsed={collapsed}>
            {apps.map((app) => (
              <AppLink key={app.installationId} app={app} collapsed={collapsed} />
            ))}
          </NavGroup>
        ) : null}
        <NavDisclosure
          key={collapsed ? 'workspace-panel' : 'workspace-disclosure'}
          label="Workspace"
          icon={workspaceAnimation}
          collapsed={collapsed}
          separated
          onNavigate={onNavigate}
        >
          {(navigate) => (
            <>
              {jobsAvailable ? (
                <NavLink to="/jobs" icon={workflowAnimation} label="Jobs" onNavigate={navigate} />
              ) : null}
              {routinesAvailable && !jobsAvailable ? (
                <NavLink
                  to="/routines"
                  icon={workflowAnimation}
                  label="Routines"
                  onNavigate={navigate}
                />
              ) : null}
              <NavLink
                to="/customer-agents"
                icon={headphonesAnimation}
                label="Customer agents"
                onNavigate={navigate}
              />
              <NavLink
                to="/extensions"
                icon={packageAnimation}
                label="Extensions"
                onNavigate={navigate}
              />
              <NavLink to="/schema" icon={databaseAnimation} label="Schema" onNavigate={navigate} />
              {viewLevel === 'agent' ? (
                <NavLink
                  to="/briefing"
                  icon={messageSquareAnimation}
                  label="Agent briefing"
                  onNavigate={navigate}
                />
              ) : null}
            </>
          )}
        </NavDisclosure>
      </nav>
      <div
        className={cn(
          'flex shrink-0 items-center gap-2 p-2 md:h-[var(--workspace-footer-height)]',
          collapsed ? 'justify-center' : '',
        )}
      >
        <Menu
          label="Account"
          onKeyDown={(event) => {
            const key = event.nativeEvent;
            if (!key.repeat && key.key === HELP_SHORTCUT && isPageKey(key)) {
              onShortcuts(accountButton.current);
              return true;
            }
            if (matchesThemeShortcut(key)) {
              event.preventDefault();
              cycleTheme();
            } else if (matchesModifier(key, '.')) {
              event.preventDefault();
              onViewLevelChange(nextViewLevel(viewLevel));
            }
            return false;
          }}
          align={collapsed ? 'start' : 'end'}
          trigger={
            <SidebarIconButton
              icon={chevronDownAnimation}
              size={14}
              ref={accountButton}
              aria-label={`Account: ${user.name}`}
              title={collapsed ? user.name : undefined}
              className={cn(
                'flex min-w-0 items-center gap-2 rounded-md text-left hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11',
                collapsed ? 'p-0.5' : 'flex-1 p-1',
              )}
            >
              {(icon) => (
                <>
                  <span
                    aria-hidden
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-muted text-[11px] font-semibold"
                  >
                    {initials(user.name)}
                  </span>
                  {collapsed ? null : (
                    <>
                      <span className="min-w-0 flex-1 leading-tight">
                        <span className="block truncate text-sm font-medium">{user.name}</span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {user.detail}
                          {viewLevel === 'off' ? '' : ` · ${VIEW_LABELS[viewLevel]} view`}
                        </span>
                      </span>
                      {icon}
                    </>
                  )}
                </>
              )}
            </SidebarIconButton>
          }
        >
          {accounts ? (
            <>
              <AccountMenuLink
                to="/account"
                icon={userAnimation}
                label="Your account"
                detail={accounts.email}
                onNavigate={onNavigate}
              />
              <AccountMenuLink
                to="/settings"
                icon={settingsAnimation}
                label="Workspace settings"
                detail={workspace}
                onNavigate={onNavigate}
              />
              {accounts.manageHref ? (
                <MenuLink>
                  <a href={accounts.manageHref}>Manage workspaces</a>
                </MenuLink>
              ) : null}
              <MenuSeparator />
            </>
          ) : null}
          <MenuHeading>
            <span className="flex items-center justify-between gap-2">
              View
              <ShortcutKeys keys={VIEW_SHORTCUT} />
            </span>
          </MenuHeading>
          <MenuSteps
            label="View"
            value={viewLevel}
            options={VIEW_LEVELS.map((level) => ({ value: level, label: VIEW_LABELS[level] }))}
            onChange={onViewLevelChange}
          />
          <MenuSeparator />
          <MenuHeading>
            <span className="flex items-center justify-between gap-2">
              Theme
              <ShortcutKeys keys={THEME_SHORTCUT} />
            </span>
          </MenuHeading>
          <MenuSteps label="Theme" value={theme} options={themeOptions} onChange={setTheme} />
          <MenuSeparator />
          <SidebarMenuAction
            icon={commandAnimation}
            shortcut={HELP_SHORTCUT}
            onSelect={() => onShortcuts(accountButton.current)}
          >
            Keyboard shortcuts
          </SidebarMenuAction>
          <SidebarItemIcon
            icon={bookOpenAnimation}
            size={14}
            render={(icon, events) => (
              <MenuLink>
                <a
                  {...events}
                  href="https://docs.retainer.tamloot.cc/docs/"
                  target="_blank"
                  rel="noreferrer"
                >
                  {icon}
                  Documentation
                  <ExternalLink size={12} className="ml-auto text-muted-foreground" />
                </a>
              </MenuLink>
            )}
          />
          <MenuSeparator />
          <SidebarMenuAction icon={logOutAnimation} onSelect={onSignOut}>
            Sign out
          </SidebarMenuAction>
        </Menu>
      </div>
    </>
  );
}

/** The icon rail opens the same links in an anchored panel. */
function NavDisclosure({
  label,
  icon,
  collapsed,
  separated,
  onNavigate,
  children,
}: {
  label: string;
  icon: Animation;
  collapsed: boolean;
  separated?: boolean;
  onNavigate?: () => void;
  children: (navigate: (() => void) | undefined) => ReactNode;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const trigger = (
    <NavDisclosureTrigger
      icon={icon}
      label={label}
      collapsed={collapsed}
      {...(collapsed ? {} : { 'aria-expanded': open, 'aria-controls': id })}
      title={collapsed ? label : undefined}
      onClick={collapsed ? undefined : () => setOpen(!open)}
    />
  );
  return (
    <div className={cn('shrink-0', separated && 'mt-4')}>
      {collapsed ? (
        <Popover
          trigger={trigger}
          label={label}
          open={open}
          onOpenChange={setOpen}
          side="right"
          onOpenAutoFocus={(event) => {
            const firstLink =
              event.currentTarget instanceof HTMLElement
                ? event.currentTarget.querySelector('a[href]')
                : null;
            if (firstLink instanceof HTMLElement) {
              event.preventDefault();
              firstLink.focus({ preventScroll: true });
            }
          }}
          className="block max-h-[var(--radix-popover-content-available-height)] w-56 overflow-y-auto p-1"
        >
          {children(() => {
            setOpen(false);
            onNavigate?.();
          })}
        </Popover>
      ) : (
        <>
          {trigger}
          <div id={id} hidden={!open}>
            {open ? (
              <div className="flex flex-col gap-0.5 pt-0.5 pl-4">{children(onNavigate)}</div>
            ) : null}
          </div>
        </>
      )}
    </div>
  );
}

/** Passes through the props and ref Radix's `asChild` trigger adds. */
function NavDisclosureTrigger({
  icon,
  label,
  collapsed,
  ...props
}: { icon: Animation; label: string; collapsed: boolean } & ComponentProps<'button'>) {
  return (
    <SidebarItemIcon
      icon={icon}
      render={(icon, events) => (
        <button
          {...events}
          {...props}
          type="button"
          className={cn(navItem(collapsed), 'group text-left', !collapsed && 'w-full')}
        >
          {icon}
          <span className={collapsed ? 'sr-only' : 'min-w-0 flex-1 truncate'}>{label}</span>
          {collapsed ? null : (
            <ChevronRight
              size={14}
              className="shrink-0 opacity-60 transition-transform group-aria-expanded:rotate-90 motion-reduce:transition-none"
            />
          )}
        </button>
      )}
    />
  );
}

function PinnableTypes({
  label,
  objects,
  favorites,
  onToggleFavorite,
  onNavigate,
}: {
  label: string;
  objects: ShellObject[];
  favorites: string[];
  onToggleFavorite: (name: string) => void;
  onNavigate?: () => void;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset groups form controls; these are links.
    <div role="group" aria-label={label} className="flex flex-col gap-0.5">
      {objects.map((object) => {
        const pinned = favorites.includes(object.name);
        return (
          <div key={object.name} className="group/row flex items-center gap-1">
            <ObjectLink object={object} className="min-w-0 flex-1" onNavigate={onNavigate} />
            <SidebarItemIcon
              icon={bookmarkAnimation}
              active={pinned}
              size={14}
              render={(icon, events) => (
                <button
                  {...events}
                  type="button"
                  aria-label={`Pin ${object.label} to Favorites`}
                  aria-pressed={pinned}
                  title={pinned ? 'Remove from Favorites' : 'Pin to Favorites'}
                  onClick={() => onToggleFavorite(object.name)}
                  className="group flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 hover:bg-hover hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover/row:opacity-100 aria-pressed:text-accent aria-pressed:opacity-100 any-pointer-coarse:size-11 any-pointer-coarse:opacity-100"
                >
                  {icon}
                </button>
              )}
            />
          </div>
        );
      })}
    </div>
  );
}

function ObjectLink({
  object,
  collapsed = false,
  className,
  onNavigate,
}: {
  object: ShellObject;
  collapsed?: boolean;
  className?: string;
  onNavigate?: () => void;
}) {
  return (
    <NavLink
      to="/o/$object"
      params={{ object: object.name }}
      icon={OBJECT_ANIMATIONS[objectIconName(object.name, object.class)]}
      color={objectColor(object.name)}
      label={object.label}
      collapsed={collapsed}
      onNavigate={onNavigate}
      className={className}
    />
  );
}

/** A labeled group of sidebar links; the icon rail only keeps a gap for it. */
function NavGroup({
  label,
  collapsed,
  children,
}: {
  label: string;
  collapsed: boolean;
  children: ReactNode;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset groups form controls; these are links.
    <div role="group" aria-label={label} className="flex flex-col gap-0.5">
      {collapsed ? (
        <div aria-hidden className="h-4 shrink-0" />
      ) : (
        <p aria-hidden className="px-2 pb-1 pt-4 text-[11px] font-medium text-muted-foreground">
          {label}
        </p>
      )}
      {children}
    </div>
  );
}

const navItem = (collapsed: boolean) =>
  cn(
    'relative flex h-8 shrink-0 items-center gap-2.5 rounded-md text-sm text-muted-foreground transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11',
    'data-[status=active]:bg-selection data-[status=active]:font-medium data-[status=active]:text-accent',
    collapsed ? 'mx-auto w-8 justify-center' : 'px-2',
  );

const RECORD_MARK = {
  recording: { label: 'Recording', description: 'Recording now', tone: 'text-destructive' },
  busy: { label: 'Processing', description: 'A recording is being processed', tone: 'text-info' },
  failed: {
    label: 'Needs attention',
    description: 'A recording needs attention',
    tone: 'text-destructive',
  },
} as const;

/** Record: opens the recorder and the member's recordings, beside the sidebar. */
function RecordButton({ recorder, collapsed }: { recorder: ShellRecorder; collapsed: boolean }) {
  const description = useId();
  const mark = recorder.mark ? RECORD_MARK[recorder.mark] : null;
  return (
    <>
      {mark ? (
        <span id={description} className="sr-only">
          {mark.description}
        </span>
      ) : null}
      <Popover
        label="Record"
        open={recorder.open}
        onOpenChange={recorder.onOpenChange}
        side="right"
        className="w-[min(92vw,24rem)]"
        trigger={
          <SidebarIconButton
            // A ring and a dot: the record symbol at sidebar size.
            icon={discAnimation}
            aria-label={collapsed ? 'Record' : undefined}
            aria-describedby={mark ? description : undefined}
            title={mark?.description ?? 'Record'}
            className={navItem(collapsed)}
          >
            {(icon) => (
              <>
                {icon}
                <span className={collapsed ? 'sr-only' : 'flex-1 text-left'}>Record</span>
                {mark && !collapsed ? (
                  <span aria-hidden className={cn('truncate text-xs', mark.tone)}>
                    {mark.label}
                  </span>
                ) : null}
                {mark && collapsed ? (
                  <span
                    aria-hidden
                    className={cn(
                      'absolute right-1 top-1 h-2 w-2 rounded-full bg-current',
                      mark.tone,
                      recorder.mark === 'recording' && 'motion-safe:animate-pulse',
                    )}
                  />
                ) : null}
              </>
            )}
          </SidebarIconButton>
        }
      >
        {recorder.panel}
      </Popover>
    </>
  );
}

/** An app on its own site: it opens in a new tab, where Retainer signs the person in. */
function AppLink({ app, collapsed }: { app: ShellApp; collapsed: boolean }) {
  return (
    <SidebarItemIcon
      icon={APP_ICONS[app.icon]}
      render={(icon, events) => (
        <a
          {...events}
          href={app.url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={collapsed ? app.label : undefined}
          title={collapsed ? app.label : undefined}
          className={navItem(collapsed)}
        >
          {icon}
          {collapsed ? null : <span className="truncate">{app.label}</span>}
        </a>
      )}
    />
  );
}

function NavLink({
  to,
  params,
  icon,
  color,
  label,
  collapsed = false,
  exact = false,
  className,
  onNavigate,
  children,
}: {
  to:
    | '/'
    | '/calendar'
    | '/review'
    | '/o/$object'
    | '/schema'
    | '/briefing'
    | '/activity'
    | '/extensions'
    | '/routines'
    | '/jobs'
    | '/customer-agents'
    | '/chat'
    | '/dashboards'
    | '/settings';
  params?: { object: string };
  icon: Animation;
  color?: CategoryColor;
  label: string;
  collapsed?: boolean;
  exact?: boolean;
  className?: string;
  onNavigate?: () => void;
  children?: ReactNode;
}) {
  return (
    <SidebarItemIcon
      icon={icon}
      color={color}
      render={(icon, events) => (
        <Link
          {...events}
          to={to}
          params={params as never}
          activeOptions={{ exact, includeSearch: false }}
          onClick={onNavigate}
          aria-label={collapsed ? label : undefined}
          title={collapsed ? label : undefined}
          className={cn(navItem(collapsed), className)}
        >
          {icon}
          {collapsed ? null : <span className="truncate">{label}</span>}
          {children}
        </Link>
      )}
    />
  );
}

function SidebarItemIcon({
  icon,
  active,
  color,
  size = 16,
  render,
}: {
  icon: Animation;
  active?: boolean;
  color?: CategoryColor;
  size?: number;
  render: (icon: ReactNode, events: Omit<EventProps, 'onClick'>) => ReactElement;
}) {
  // Controlled toggles display their current state. Other glyphs play from the row.
  const interaction =
    active !== undefined
      ? 'click-toggle'
      : icon.interaction?.startsWith('hover')
        ? icon.interaction
        : 'hover-replay';
  return (
    <UseAnimations
      animation={icon}
      active={active}
      interaction={interaction}
      size={size}
      className={cn('shrink-0 [&_svg]:scale-125', color && 'category-color')}
      style={{ overflow: 'visible' }}
      render={({ onClick: _onClick, ...events }, iconProps) =>
        render(<span {...iconProps} data-color={color} />, events)
      }
    />
  );
}

/** A button that plays its glyph from the whole row; passes through the props and ref Radix's `asChild` trigger adds. */
function SidebarIconButton({
  icon,
  size,
  children,
  title,
  ...props
}: {
  icon: Animation;
  size?: number;
  children: (icon: ReactNode) => ReactNode;
} & Omit<ComponentProps<'button'>, 'children'>) {
  return (
    <SidebarItemIcon
      icon={icon}
      size={size}
      render={(icon, events) => {
        const control = (
          <button {...events} {...props} type="button">
            {children(icon)}
          </button>
        );
        return title ? <ActionTooltip label={title}>{control}</ActionTooltip> : control;
      }}
    />
  );
}

function SidebarMenuAction({
  icon,
  onSelect,
  shortcut,
  children,
}: {
  icon: Animation;
  onSelect: () => void;
  shortcut?: string;
  children: ReactNode;
}) {
  return (
    <SidebarItemIcon
      icon={icon}
      size={14}
      render={(icon, events) => (
        <MenuAction {...events} onSelect={onSelect} shortcut={shortcut}>
          {icon}
          {children}
        </MenuAction>
      )}
    />
  );
}

function AccountMenuLink({
  to,
  icon,
  label,
  detail,
  onNavigate,
}: {
  to: '/account' | '/settings';
  icon: Animation;
  label: string;
  detail: string;
  onNavigate?: () => void;
}) {
  return (
    <SidebarItemIcon
      icon={icon}
      size={15}
      render={(icon, events) => (
        <MenuLink>
          <Link
            {...events}
            to={to}
            onClick={onNavigate}
            style={{ height: 'auto' }}
            className="py-1.5"
          >
            {icon}
            <span className="min-w-0">
              {label}
              <small className="block max-w-56 truncate text-muted-foreground">{detail}</small>
            </span>
          </Link>
        </MenuLink>
      )}
    />
  );
}
