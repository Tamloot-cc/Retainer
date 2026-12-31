import { Trans, useLingui } from '@lingui/react/macro';
import type { ObjectView } from '@retainer/shared';
import { useQueries, useQuery } from '@tanstack/react-query';
import { useNavigate, useRouter } from '@tanstack/react-router';
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  CalendarDays,
  Clock3,
  CornerDownLeft,
  Disc,
  FileText,
  Home,
  Layers,
  LayoutDashboard,
  Lightbulb,
  Loader2,
  MessageSquare,
  Plus,
  Puzzle,
  Search,
  Settings,
  ShieldCheck,
  Workflow,
  X,
} from 'lucide-react';
import {
  lazy,
  type ReactNode,
  type RefObject,
  Suspense,
  useContext,
  useRef,
  useState,
} from 'react';
import { useAccount } from '../accounts/context.js';
import { api, canMutate, useWorkspace } from '../api/client.js';
import { useDisplay, useUiFormat } from '../locales/format.js';
import {
  Command,
  CommandDialog,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '../ui/command.js';
import { ShortcutKeys } from '../ui/core.js';
import { ObjectIcon, RecordAvatar } from '../ui/index.js';
import { DISMISS_SHORTCUT, SUBMIT_SHORTCUT } from '../ui/keyboard.js';
import { ActionTooltip } from '../ui/tooltip.js';
import { isSimple, VIEW_ICONS, VIEW_LEVELS, VIEW_SHORTCUT, ViewContext } from '../ui/view-level.js';
import { canStart, newWorkKind } from './agent/chats-search.js';
import {
  type RecentCommand,
  readRecentCommands,
  recentCommandsKey,
  rememberCommand,
} from './command-recents.js';
import { useRecorder } from './recordings/use-recorder.js';
import {
  eventTitle,
  objectLabel,
  QueryError,
  recordTitle,
  sortObjects,
  useDebounced,
  type ViewSearch,
} from './state.js';
import { useWhatsAppOn } from './whatsapp/state.js';

const CreateRecordDialog = lazy(() =>
  import('./records/create-record.js').then((m) => ({ default: m.CreateRecordDialog })),
);

type Item = {
  id: string;
  title: string;
  detail?: string;
  icon: ReactNode;
  to?: string;
  search?: ViewSearch;
  create?: ObjectView;
  recent?: RecentCommand;
  hint?: string;
  /** Done in place, without going anywhere. */
  run?: () => void;
};

/** Text highlighting is presentation only; the server owns data matching and ranking. */
export function Highlight({ text, query }: { text: string; query: string }) {
  const words = query
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!words.length) return <>{text}</>;
  const pattern = new RegExp(`(${words.join('|')})`, 'gi');
  const parts: ReactNode[] = [];
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    parts.push(text.slice(offset, match.index));
    parts.push(
      <mark key={match.index} className="bg-transparent font-semibold text-inherit">
        {match[0]}
      </mark>,
    );
    offset = match.index + match[0].length;
  }
  parts.push(text.slice(offset));
  return <>{parts}</>;
}

export function CommandPalette({
  open,
  onOpenChange,
  onHomeNavigate,
  opener,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onHomeNavigate: () => void;
  opener: RefObject<HTMLElement | null>;
}) {
  const { t } = useLingui();
  const { session } = useWorkspace();
  const [creating, setCreating] = useState<ObjectView | null>(null);
  const navigate = useNavigate();
  return (
    <>
      <CommandDialog
        open={open}
        title={t`Search and commands`}
        onOpenChange={onOpenChange}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (!creating && document.activeElement === document.body && opener.current?.isConnected)
            opener.current.focus({ preventScroll: true });
        }}
      >
        {open ? (
          <PaletteContents
            onClose={() => onOpenChange(false)}
            onCreate={setCreating}
            onHomeNavigate={onHomeNavigate}
          />
        ) : null}
      </CommandDialog>
      {creating && canMutate(session) ? (
        <Suspense fallback={null}>
          <CreateRecordDialog
            key={`${session.workspace.id}:${creating.nameSingular}`}
            object={creating}
            returnFocus={opener.current ?? undefined}
            onClose={() => setCreating(null)}
            onCreated={(id) => {
              setCreating(null);
              void navigate({ to: '/r/$id', params: { id } });
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
}

function PaletteContents({
  onClose,
  onCreate,
  onHomeNavigate,
}: {
  onClose: () => void;
  onCreate: (object: ObjectView) => void;
  onHomeNavigate: () => void;
}) {
  const { t } = useLingui();

  const display = useDisplay();
  const format = useUiFormat();
  const { session, schema } = useWorkspace();
  const whatsappOn = useWhatsAppOn();
  const { recorder } = useRecorder(session);
  const titleOf = (record: { label: string | null }) => recordTitle(record, t`Untitled record`);
  const account = useAccount();
  const router = useRouter();
  const navigate = useNavigate();
  const [text, setText] = useState('');
  const [expanded, setExpanded] = useState(false);
  const view = useContext(ViewContext);
  const simple = isSimple(view.level);
  const [selected, setSelected] = useState('');
  const newTab = useRef(false);
  const typed = text.trim();
  const query = useDebounced(typed);
  const limit = expanded ? 50 : 5;
  const results = useQuery({
    queryKey: [session.workspace.id, 'search', 'command', query, limit],
    enabled: !!query && typed === query,
    queryFn: ({ signal }) => api.search({ query, limit, includeContext: true }, signal),
    retry: false,
  });
  // Never let hits for the previous query be selected while the debounce settles.
  const data = typed === query && typed ? results.data : undefined;
  const searching = !!typed && (typed !== query || results.isFetching);
  const key = recentCommandsKey(session);
  const [recent] = useState(() => readRecentCommands(key));
  const recentRecords = recent.filter((r) => r.kind === 'record');
  const checked = useQueries({
    queries: recentRecords.map((r) => ({
      queryKey: [session.workspace.id, 'command-recent', r.id],
      queryFn: ({ signal }: { signal: AbortSignal }) => api.record(r.id, [], signal),
      enabled: !typed,
      staleTime: 0,
      retry: false,
    })),
  });
  const objects = sortObjects(schema.objects);
  const destinations: Item[] = [
    {
      id: 'home',
      title: t`Home`,
      detail: t`Workspace overview`,
      icon: <Home size={17} />,
      to: '/',
    },
    {
      id: 'review',
      title: t`Review`,
      detail: t`Conflicts and suggestions`,
      icon: <ShieldCheck size={17} />,
      to: '/review',
    },
    {
      id: 'activity',
      title: t`Activity`,
      detail: t`Events across your workspace`,
      icon: <CalendarDays size={17} />,
      to: '/activity',
    },
    {
      id: 'schema',
      title: t`Schema`,
      detail: t`Objects and fields`,
      icon: <Layers size={17} />,
      to: '/schema',
    },
    {
      id: 'extensions',
      title: t`Extensions`,
      detail: t`Connected apps and integrations`,
      icon: <Puzzle size={17} />,
      to: '/extensions',
    },
    { id: 'calendar', title: t`Calendar`, icon: <CalendarDays size={17} />, to: '/calendar' },
    session.agentsAvailable
      ? { id: 'agents', title: t`Agents`, icon: <Workflow size={17} />, to: '/agents' }
      : {
          id: 'automations',
          title: t`Automations`,
          icon: <Workflow size={17} />,
          to: '/automations',
        },
    // Always here, so a server without a Pages address can say how to set one.
    { id: 'pages', title: t`Pages`, icon: <FileText size={17} />, to: '/pages' },
    ...(whatsappOn
      ? [{ id: 'whatsapp', title: t`WhatsApp`, icon: <MessageSquare size={17} />, to: '/whatsapp' }]
      : []),
    // The same test as the sidebar's link.
    ...(recorder
      ? [{ id: 'recordings', title: t`Recordings`, icon: <Disc size={17} />, to: '/recordings' }]
      : []),
    ...(session.agentAvailable
      ? [
          { id: 'chat', title: t`Chat`, icon: <MessageSquare size={17} />, to: '/chat' },
          {
            id: 'dashboards',
            title: t`Dashboards`,
            icon: <LayoutDashboard size={17} />,
            to: '/dashboards',
          },
        ]
      : []),
    ...(view.level === 'agent'
      ? [
          {
            id: 'briefing',
            title: t`Agent briefing`,
            icon: <MessageSquare size={17} />,
            to: '/briefing',
          },
        ]
      : []),
    ...(account || simple
      ? [
          {
            id: 'settings',
            title: t`Settings`,
            detail: t`Workspace and personal settings`,
            icon: <Settings size={17} />,
            to: '/settings',
          },
        ]
      : []),
  ].filter((item) => !simple || !['schema', 'extensions', 'review'].includes(item.id));
  const objectItems: Item[] = objects.map((o) => ({
    id: `object:${o.nameSingular}`,
    title: o.labelPlural,
    detail: o.class === 'event' ? t`Browse events` : t`Browse records`,
    icon: <ObjectIcon name={o.nameSingular} objectClass={o.class} />,
    to: `/o/${o.nameSingular}`,
    recent: { kind: 'object', id: o.nameSingular },
  }));
  const actions: Item[] = canMutate(session)
    ? objects
        .filter((o) => o.class === 'entity')
        .map((o) => ({
          id: `create:${o.nameSingular}`,
          title: simple ? t`Add ${o.labelSingular}` : t`Create ${o.labelSingular}`,
          detail: t`Add a record`,
          icon: <Plus size={17} />,
          create: o,
        }))
    : [];
  const starts = newWorkKind(session);
  if (!simple && canStart(starts, session))
    actions.unshift({
      id: `new-${starts}`,
      title: starts === 'agent' ? t`New agent` : t`New automation`,
      icon: <Plus size={17} />,
      run: () => void navigate({ to: '/chat', search: { new: starts } }),
    });
  // The View control's levels, for everyone (agent view spec §3).
  const viewTitles = {
    simple: t`Switch to Simple view`,
    off: t`Switch to Standard view`,
    agent: t`Switch to Agent view`,
  };
  const viewShortcut = display(VIEW_SHORTCUT);
  const viewActions: Item[] = VIEW_LEVELS.filter((level) => level !== view.level).map((level) => {
    const Icon = VIEW_ICONS[level];
    return {
      id: `view:${level}`,
      title: viewTitles[level],
      detail: t`View · ${viewShortcut} steps through them`,
      icon: <Icon size={17} />,
      run: () => view.set(level),
    };
  });
  const normalizedQuery = normalize(typed);
  const match = (item: Item) =>
    !typed || normalize(`${item.title} ${item.id} ${item.detail ?? ''}`).includes(normalizedQuery);
  const recents: Item[] = recent
    .flatMap((r) => {
      if (r.kind === 'object')
        return objectItems
          .filter((o) => o.recent?.id === r.id)
          .map((o) => ({ ...o, id: `recent:${o.id}` }));
      const check = checked[recentRecords.findIndex((v) => v.id === r.id)];
      // A failed revalidation must not expose an earlier cached label.
      const record = check?.isSuccess && !check.isFetching ? check.data : undefined;
      if (!record || !schema.objects.some((o) => o.nameSingular === record.object)) return [];
      return [
        {
          id: `recent:${record.id}`,
          title: titleOf(record),
          detail: objectLabel(schema, record.object),
          icon: (
            <RecordAvatar
              id={record.id}
              name={titleOf(record)}
              object={record.object}
              objectClass={record.event ? 'event' : 'entity'}
            />
          ),
          to: `${record.event ? '/e' : '/r'}/${record.id}`,
          recent: { kind: 'record' as const, id: record.id },
        },
      ];
    })
    .filter((item, index, items) => items.findIndex((other) => other.id === item.id) === index);
  const records: Item[] = (data?.records ?? []).map((r) => ({
    id: `record:${r.id}`,
    title: titleOf(r),
    detail: [objectLabel(schema, r.object), r.detail].filter(Boolean).join(' · '),
    icon: <RecordAvatar id={r.id} name={titleOf(r)} object={r.object} />,
    to: `/r/${r.id}`,
    recent: { kind: 'record', id: r.id },
    hint: r.match === 'similar_label' ? t`Similar name` : undefined,
  }));
  const facts: Item[] = (simple ? [] : (data?.facts ?? [])).flatMap((f) => {
    const record = f.record ? data?.references?.[f.record] : undefined;
    if (!record && (!account || !f.profile)) return [];
    return [
      {
        id: `fact:${f.id}`,
        title: f.content,
        detail: record
          ? `${titleOf(record)} · ${objectLabel(schema, record.object)}`
          : f.profile === 'me'
            ? t`Personal memory`
            : t`Workspace memory`,
        icon: <Lightbulb size={17} />,
        to: record ? `/r/${record.id}` : '/settings',
        search: record ? { tab: 'facts', fact: f.id } : { tab: 'memory' },
      },
    ];
  });
  const events: Item[] = (data?.events ?? []).map((e) => ({
    id: `event:${e.id}`,
    title: eventTitle(e, t`Untitled event`),
    detail: [
      objectLabel(schema, e.type),
      format.date(new Date(e.occurredAt)),
      ...e.records.slice(0, 2).flatMap((id) => {
        const record = data?.references?.[id];
        return record ? [titleOf(record)] : [];
      }),
    ].join(' · '),
    icon: <ObjectIcon name={e.type} objectClass="event" />,
    to: `/e/${e.id}`,
    recent: { kind: 'record', id: e.id },
  }));
  const groups = [
    { id: 'recent', title: t`Recent`, items: typed ? [] : recents },
    { id: 'go-to', title: t`Go to`, items: [...objectItems, ...destinations].filter(match) },
    { id: 'records', title: t`Records`, items: records },
    { id: 'facts', title: t`Facts`, items: facts },
    { id: 'events', title: t`Events`, items: events },
    { id: 'actions', title: t`Actions`, items: [...actions, ...viewActions].filter(match) },
  ];
  const items = groups.flatMap((group) => group.items);
  const more =
    !expanded &&
    data &&
    [data.records, ...(simple ? [] : [data.facts]), data.events].some(
      (hits) => hits.length === limit,
    );
  const activate = (item: Item) => {
    if (item.run) {
      onClose();
      item.run();
      return;
    }
    if (item.create) {
      onClose();
      onCreate(item.create);
      return;
    }
    if (!item.to) return;
    if (item.recent) rememberCommand(key, item.recent);
    if (newTab.current) {
      window.open(
        router.buildLocation({ to: item.to, search: item.search ?? {} }).href,
        '_blank',
        'noopener,noreferrer',
      );
    } else {
      onClose();
      if (item.id === 'home') onHomeNavigate();
      void navigate({ to: item.to, search: item.search ?? {} });
    }
  };
  const current = items.find((item) => item.id === selected);
  return (
    <Command
      label={t`Search the workspace`}
      shouldFilter={false}
      loop
      value={selected}
      onValueChange={setSelected}
      onKeyDownCapture={(e) => {
        newTab.current = e.metaKey || e.ctrlKey;
      }}
      onClickCapture={(e) => {
        newTab.current = e.metaKey || e.ctrlKey;
      }}
    >
      <div className="flex items-center gap-3 border-b border-border px-4">
        <Search size={19} className="shrink-0 text-muted-foreground" />
        <CommandInput
          autoFocus
          aria-label={t`Search the workspace`}
          placeholder={t`Search or run a command…`}
          maxLength={500}
          value={text}
          onValueChange={(value) => {
            setText(value);
            setExpanded(false);
            setSelected('');
          }}
          className="h-14 min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground"
        />
        {searching ? (
          <Loader2
            size={16}
            className="text-muted-foreground motion-safe:animate-spin"
            aria-label={t`Searching`}
          />
        ) : null}
        <ActionTooltip label={t`Close search`} shortcut={DISMISS_SHORTCUT}>
          <button
            type="button"
            onClick={onClose}
            aria-label={t`Close search`}
            className="rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:grid pointer-coarse:size-11 pointer-coarse:shrink-0 pointer-coarse:place-items-center"
          >
            <span className="pointer-coarse:hidden">{DISMISS_SHORTCUT}</span>
            <X size={16} className="hidden pointer-coarse:block" />
          </button>
        </ActionTooltip>
      </div>
      <CommandList aria-label={t`Search results`} aria-busy={searching}>
        {groups.map((group) =>
          group.items.length ? (
            <CommandGroup key={group.id} heading={group.title}>
              {group.items.map((item) => (
                <CommandItem key={item.id} value={item.id} onSelect={() => activate(item)}>
                  <span className="flex size-8 shrink-0 items-center justify-center text-muted-foreground">
                    {item.icon}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate" dir="auto">
                      {item.create && simple ? (
                        <Trans>
                          Add{' '}
                          <bdi>
                            <Highlight text={item.create.labelSingular} query={typed} />
                          </bdi>
                        </Trans>
                      ) : item.create ? (
                        <Trans>
                          Create{' '}
                          <bdi>
                            <Highlight text={item.create.labelSingular} query={typed} />
                          </bdi>
                        </Trans>
                      ) : (
                        <Highlight text={item.title} query={typed} />
                      )}
                    </span>
                    {item.detail ? (
                      <span className="block truncate text-xs text-muted-foreground" dir="auto">
                        <Highlight text={item.detail} query={typed} />
                      </span>
                    ) : null}
                  </span>
                  {item.hint ? (
                    <span className="shrink-0 text-[10px] text-muted-foreground">{item.hint}</span>
                  ) : null}
                  <ArrowRight
                    size={14}
                    className="text-muted-foreground opacity-50 rtl:rotate-180"
                  />
                </CommandItem>
              ))}
            </CommandGroup>
          ) : null,
        )}
        {typed === query && results.error ? (
          <div className="px-3 py-4">
            <QueryError
              error={results.error}
              title={t`Couldn’t search the workspace`}
              retry={() => void results.refetch()}
              retrying={results.isFetching}
            />
          </div>
        ) : null}
        {!items.length && !searching && !results.error ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
            <Search size={24} className="text-muted-foreground" />
            <p className="text-sm font-medium">{t`No results for “${display(typed)}”`}</p>
            <p className="text-xs text-muted-foreground">
              <Trans>Try a name, email, keyword, or page name.</Trans>
            </p>
          </div>
        ) : null}
        {more ? (
          <CommandGroup>
            <CommandItem value="more" onSelect={() => setExpanded(true)}>
              <Search size={16} /> <Trans>Show more results</Trans>{' '}
              <span className="ms-auto text-xs text-muted-foreground">
                <Trans>Up to 50 per category</Trans>
              </span>
            </CommandItem>
          </CommandGroup>
        ) : null}
      </CommandList>
      <div className="flex h-10 items-center justify-between gap-2 border-t border-border px-4 text-[11px] text-muted-foreground">
        <span className="flex items-center gap-1">
          <ArrowUp size={12} />
          <ArrowDown size={12} /> <Trans>Navigate</Trans>{' '}
          <CornerDownLeft size={12} className="ms-2" /> {current?.create ? t`Create` : t`Open`}
        </span>
        {current?.to ? (
          <span className="hidden items-center gap-2 sm:inline-flex">
            <Trans>Open in new tab</Trans> <ShortcutKeys keys={SUBMIT_SHORTCUT} />
          </span>
        ) : (
          <span className="flex items-center gap-1">
            <Clock3 size={12} /> <bdi>{session.workspace.name}</bdi>
          </span>
        )}
      </div>
    </Command>
  );
}
function normalize(text: string) {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();
}
