import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { ObjectView, QueryInput, RecordPage, UpdateViewInput } from '@retainer/shared';
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useParams } from '@tanstack/react-router';
import { BookmarkPlus, ChevronLeft, ChevronRight, Play, Plus, Save, Search, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { useSavedFeatureOpen } from '../../api/feature-activity.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { pickerFor } from '../../fields/common.js';
import { primaryCopyValue } from '../../fields/copy-value.js';
import { fields } from '../../fields/index.js';
import { membersQuery, useMemberNames } from '../../fields/member/member.js';
import { isolate } from '../../locales/format.js';
import {
  Button,
  CopyableCell,
  DataGrid,
  DescriptionLine,
  EditableCell,
  Empty,
  FilterChip,
  GridFooter,
  type GridSelection,
  Input,
  Inset,
  Loading,
  Menu,
  Muted,
  Notice,
  ObjectIcon,
  Page,
  RecordAvatar,
  RecordLink,
  recordPage,
  useSheetItem,
} from '../../ui/index.js';
import { composing, nextIndex, usePageKeys } from '../../ui/keyboard.js';
import { usePhoneLayout } from '../../ui/phone-layout.js';
import { type ShortcutEntry, usePageShortcuts } from '../../ui/shortcut-page.js';
import { canStart } from '../agent/chats-search.js';
import { newChat } from '../agent/first-message.js';
import { operationFailure } from '../automations/failure.js';
import { useRememberCommand } from '../command-recents.js';
import { useAgentDescription, useApiName, useSimple } from '../developer.js';
import {
  DEFAULT_EVENT_SORT,
  eventListObject,
  LoggedByAgents,
  occurredCalendar,
  ParticipantsCell,
  withEventValues,
} from '../events/event-list.js';
import {
  type RecordAction,
  RecordActionItems,
  useActionHost,
  useLoadedRecord,
  useRecordActions,
  useRecordMenu,
} from '../records/actions.js';
import { CreateRecordDialog } from '../records/create-record.js';
import { InlineEditor, RecordSheet } from '../records/record-view.js';
import { isWritable } from '../records/write-model.js';
import { QueryError, recordTitle, useView } from '../state.js';
import { BoardView } from './board-view.js';
import { CalendarView } from './calendar-view.js';
import { GroupedTable } from './grouped-table.js';
import { rememberView, useLastView, usePinnedView } from './last-view.js';
import { ColumnsMenu, FilterMenu, SortMenu } from './list-controls.js';
import {
  addClause,
  type ColumnPrefs,
  defaultColumnOrder,
  defaultColumnWidth,
  describeClause,
  encodeFilter,
  encodeSort,
  type FilterParts,
  isSortable,
  loadColumnPrefs,
  loadRowDensity,
  moveColumn,
  nextSort,
  type PageTrail,
  pageRange,
  parseListSearch,
  recordNextPage,
  resolveColumns,
  saveColumnPrefs,
  saveRowDensity,
  shownColumnPrefs,
} from './list-state.js';
import { pinnedMembers } from './pinned-members.js';
import {
  describeFilter,
  filterMemberIds,
  SettingsSummary,
  SimpleFilterSummary,
} from './settings-summary.js';
import {
  DeleteViewDialog,
  useSaveView,
  ViewDialog,
  ViewOptions,
  ViewSwitcher,
} from './view-bar.js';
import { parseViewDraft, viewSettings } from './view-draft.js';
import { ViewTools } from './view-tools.js';
import {
  applyChange,
  changesToSave,
  combineListSearch,
  effectiveSearch,
  filterParam,
  hasChanges,
  sortParam,
  viewColumns,
  viewsKey,
} from './views-state.js';

const PAGE_SIZE = 50;

type ListSearchText = { key: string; text: string };
type ListFilter = ListSearchText & { open: boolean };
type ListSettings = { key: string; patch: UpdateViewInput };
type ListSelection = { key: string; ids: string[] };
type ListVisit = {
  filter: ListFilter;
  simpleFilter: ListSearchText;
  picked: ListSelection;
  settings: ListSettings;
  scroll?: { top: number; left: number; anchor?: string; offset: number };
  focus?: { row: string } | 'search';
};

const histories = new WeakMap<QueryClient, Map<string, ListVisit>>();
function listHistory(client: QueryClient) {
  let history = histories.get(client);
  if (!history) {
    history = new Map();
    histories.set(client, history);
  }
  return history;
}

function gridRow(grid: HTMLElement, id: string) {
  return grid.querySelector<HTMLElement>(`tr[data-row="${CSS.escape(id)}"]`);
}

export function ObjectPage() {
  const { t } = useLingui();
  const { object: name } = useParams({ strict: false }) as { object: string };
  const { session, schema } = useWorkspace();
  const object = schema.objects.find((o) => o.nameSingular === name || o.namePlural === name);
  if (!object)
    return (
      <Page title={t`Object unavailable`}>
        <Notice error>
          <Trans>This object is no longer in the schema.</Trans>
        </Notice>
      </Page>
    );
  // Remount per object so saved column preferences are read once, on mount.
  return <ObjectList key={`${session.workspace.id}:${name}`} name={name} schemaObject={object} />;
}

function ObjectList({ name, schemaObject }: { name: string; schemaObject: ObjectView }) {
  const { t, i18n } = useLingui();
  const { session, schema } = useWorkspace();
  const { search, setSearch } = useView();
  const sheet = useSheetItem(search.record);
  const client = useQueryClient();
  const navigate = useNavigate();
  const apiName = useApiName();
  const simple = useSimple();
  const agentDescription = useAgentDescription();
  // An event type lists its built-in columns and links beside its fields (5.3).
  const object = useMemo(
    () => eventListObject(schemaObject, schema, i18n),
    [schemaObject, schema, i18n.locale, i18n],
  );
  useRememberCommand('object', object.nameSingular);
  const workspace = session.workspace.id;
  const [density, setDensity] = useState(() => loadRowDensity(() => localStorage, workspace, name));
  const [error, setError] = useState<MessageDescriptor>(),
    [createTrigger, setCreateTrigger] = useState<HTMLElement | null>(null),
    [createValues, setCreateValues] = useState<Record<string, unknown>>({}),
    [viewDialog, setViewDialog] = useState<'new' | 'edit' | 'delete' | null>(null);
  const newButton = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const gridElement = useRef<HTMLElement>(null);
  const { locationKey, resetListView } = useLocation({
    select: ({ state }) => ({
      locationKey: state.__TSR_key,
      resetListView: 'resetListView' in state && state.resetListView === true,
    }),
  });
  const entryKey = JSON.stringify([workspace, session.actor.id, name, locationKey]);
  const history = listHistory(client);
  const [entry, setEntry] = useState(() => ({ key: entryKey, restored: history.get(entryKey) }));
  const listSearch = useRef<HTMLInputElement>(null);
  const phone = usePhoneLayout();
  const searchTrigger = useRef<HTMLButtonElement>(null);
  const focusAfterViewRecovery = useRef(false);
  const writable = canMutate(session);
  // Events are created only by logging them, and cannot be merged.
  const isEvent = object.class === 'event';
  const [localPrefs, setLocalPrefs] = useState(() =>
    loadColumnPrefs(() => localStorage, workspace, name),
  );

  // A direct view link takes precedence over the pinned or last visited view.
  // Keyed by the singular name, as the view dialogs are, whichever name the address uses.
  const objectName = object.nameSingular;
  const viewListKey = viewsKey(workspace, objectName);
  const views = useQuery({
    queryKey: viewListKey,
    queryFn: (context) => readWithStaleData(context, () => api.views(objectName, context.signal)),
  });
  const draft = useQuery({
    queryKey: [workspace, 'view-open', objectName, search.draft],
    queryFn: ({ signal }) => api.checkView(parseViewDraft(search.draft ?? ''), objectName, signal),
    enabled: !!search.draft,
    retry: false,
  });
  const build = useQuery({
    queryKey: [workspace, 'build', search.build],
    queryFn: ({ signal }) => api.featureBuild(search.build ?? '', signal),
    enabled: !!search.build,
    retry: false,
  });
  const preparedView =
    !build.data?.problems?.length && build.data?.view?.preview.object === objectName
      ? build.data?.view?.preview
      : undefined;
  const draftView = search.build ? preparedView : draft.data?.ok ? draft.data.preview : undefined;
  const saved = search.view ? views.data?.views.find((v) => v.id === search.view) : undefined;
  const needsSavedView = !!search.view && !search.draft && !search.build;
  const savedViewError = needsSavedView ? views.error : null;
  const revision = client.getQueryState(viewListKey)?.dataUpdateCount ?? 0;
  const requestedId = needsSavedView ? search.view : undefined;
  const [requested, setRequested] = useState({ id: requestedId, revision });
  if (requested.id !== requestedId) setRequested({ id: requestedId, revision });
  const confirmMissing =
    needsSavedView && !saved && views.isSuccess && requested.revision === revision;
  const refetchViews = views.refetch;
  useEffect(() => {
    if (confirmMissing && !views.isFetching) void refetchViews();
  }, [confirmMissing, refetchViews, views.isFetching]);
  const missingView = needsSavedView && views.isSuccess && !saved && !confirmMissing;
  const staleView = !!(saved && savedViewError && isTransientReadError(savedViewError));
  // An event list offers a calendar of when events happened without a saved view.
  const occurred = useMemo(() => occurredCalendar(object, i18n), [object, i18n.locale, i18n]);
  const [settings, setSettings] = useState<ListSettings>(
    () => entry.restored?.settings ?? { key: '', patch: {} },
  );
  const settingsKey = search.build ?? search.draft ?? search.view ?? '';
  const overrides = settings.key === settingsKey ? settings.patch : {};
  const base = draftView ?? saved;
  const active = base && applyChange(base, overrides);
  const calendarLayout = isEvent && !active && search.layout === 'calendar';
  const kind = active?.kind ?? (calendarLayout ? 'calendar' : 'table');
  const listKey = `${settingsKey}|${kind}`;
  const [listFilter, setListFilter] = useState<ListFilter>(
    () => entry.restored?.filter ?? { key: listKey, text: '', open: false },
  );
  const currentFilter =
    listFilter.key === listKey ? listFilter : { key: listKey, text: '', open: false };
  const configuredSearch = !!active && (active.search != null || !!base?.search);
  const filterText = configuredSearch ? (active.search ?? '') : currentFilter.text;
  const [simpleFilter, setSimpleFilter] = useState<ListSearchText>(
    () => entry.restored?.simpleFilter ?? { key: listKey, text: '' },
  );
  const temporaryText = simpleFilter.key === listKey ? simpleFilter.text : '';
  const effectiveText = combineListSearch(filterText, temporaryText);
  function setTemporarySearch(text: string) {
    setSimpleFilter({ key: listKey, text });
    if (search.cursor) void setSearch({ cursor: undefined }, { replace: true });
  }
  const grouped = kind === 'table' && !!active?.groupBy;
  const [pinned, pin] = usePinnedView(workspace, objectName);
  const [detailsKey, setDetailsKey] = useState<string | null>(null);
  const details = detailsKey === settingsKey;
  const selectView = useCallback(
    (
      id: string | undefined,
      { clearRecord, ...options }: { replace?: boolean; clearRecord?: boolean } = {},
    ) => {
      setDetailsKey(null);
      rememberView(workspace, objectName, id);
      void setSearch(
        {
          view: id === 'calendar' ? undefined : id,
          draft: undefined,
          build: undefined,
          filter: undefined,
          sort: undefined,
          cursor: undefined,
          ...(clearRecord ? { record: undefined } : {}),
          month: undefined,
          layout: id === 'calendar' ? 'calendar' : undefined,
        },
        { ...options, state: (previous) => ({ ...previous, resetListView: true }) },
      );
    },
    [workspace, objectName, setSearch],
  );
  const opening = useLastView(workspace, objectName, search, pinned, selectView);
  // Until the view is known, nothing loads, so the wrong records never flash.
  const resolving =
    opening ||
    (needsSavedView && (views.isPending || confirmMissing)) ||
    (!!search.draft && draft.isPending) ||
    (!!search.build && build.isPending);
  const brokenDraft = !!(search.draft || search.build) && !resolving && !draftView;
  const draftQuery = search.build ? build : draft;
  const blocked = resolving || brokenDraft || missingView || (!!savedViewError && !staleView);
  useEffect(() => {
    if (blocked || !focusAfterViewRecovery.current) return;
    focusAfterViewRecovery.current = false;
    if (document.activeElement === document.body)
      (listSearch.current ?? searchTrigger.current)?.focus();
  }, [blocked]);
  useSavedFeatureOpen(
    'view',
    !blocked && !search.draft && !search.build ? saved?.id : undefined,
    !!saved?.issues.length,
  );

  // The URL's filter and sort are unsaved changes on top of the view.
  const effective = effectiveSearch(active, search);
  const changed = !!draftView || Object.keys(overrides).length > 0 || hasChanges(base, search);
  // Simple summarizes only the filters the view doesn't have: from a link or an edit.
  const filtersChanged =
    !!draftView ||
    'filter' in overrides ||
    'search' in overrides ||
    // Text typed in Standard's search keeps narrowing the list here.
    (!configuredSearch && !!currentFilter.text.trim()) ||
    hasChanges(base, { filter: search.filter });
  const view = parseListSearch(effective, i18n);
  const { clauses, custom } = view;
  const tableReady = !blocked && !view.error && kind === 'table' && !grouped;
  // Events are read newest first unless a sort is chosen; the header shows it.
  const implicitSort = isEvent && !view.query.sort;
  const querySort = implicitSort ? DEFAULT_EVENT_SORT : view.query.sort;
  const sort = view.sort ?? (implicitSort ? DEFAULT_EVENT_SORT[0] : undefined);
  const input: QueryInput = {
    limit: PAGE_SIZE,
    cursor: search.cursor,
    include: ['relationReferences', 'memberReferences'],
    search: effectiveText,
    ...view.query,
    ...(querySort ? { sort: querySort } : {}),
  };
  const query = useQuery({
    queryKey: [workspace, 'records', name, input],
    queryFn: (context) =>
      readWithStaleData(context, async () => {
        const page = await api.queryRecords(name, input, context.signal);
        return isEvent ? { ...page, records: page.records.map(withEventValues) } : page;
      }),
    enabled: tableReady,
    // Keeping the grid mounted during a sort preserves focus and scroll.
    // A different page or constraint must show the new results or progress.
    placeholderData: (previous, previousQuery) => {
      const prior = previousQuery?.queryKey[3] as QueryInput | undefined;
      return previousQuery?.queryKey[0] === workspace &&
        previousQuery.queryKey[2] === name &&
        prior?.search === input.search &&
        prior?.cursor === input.cursor &&
        JSON.stringify(prior?.filter) === JSON.stringify(input.filter)
        ? previous
        : undefined;
    },
    refetchOnMount: entry.restored?.picked.ids.length ? 'always' : true,
  });
  // Built once per copy of the view, so the grid's memos hold across renders.
  const activeColumns = active?.columns;
  const viewPrefs = useMemo(
    () => base && viewColumns({ ...base, columns: activeColumns ?? null }),
    [base, activeColumns],
  );
  const prefs = base ? viewPrefs : localPrefs;

  // Cursors only go forward; remember each page's predecessor for "Previous".
  const viewKey = `${settingsKey}|${effective.filter ?? ''}|${effective.sort ?? ''}|${input.search ?? ''}`;
  const [trail, setTrail] = useState<{ key: string; pages: PageTrail }>({
    key: viewKey,
    pages: {},
  });
  const pages = trail.key === viewKey ? trail.pages : {};

  const columns = useMemo(() => resolveColumns(object, prefs), [object, prefs]);
  const count = useQuery({
    queryKey: [workspace, 'aggregate', name, 'count', view.query.filter, input.search],
    queryFn: ({ signal }) =>
      api.aggregate(
        name,
        { filter: view.query.filter, search: input.search, aggregates: [] },
        signal,
      ),
    enabled: tableReady,
  });

  const order = useMemo(
    () => columns.filter((f) => f.name !== object.labelField).map((f) => f.name),
    [columns, object],
  );
  const gridColumns = useMemo(
    () =>
      columns.map((f, i) => ({
        id: f.name,
        label: f.label,
        description: f.description,
        apiName: apiName(f.name),
        width: prefs?.widths[f.name] ?? defaultColumnWidth(f, i === 0),
        sortable: isSortable(f),
        pinned: i === 0,
      })),
    [columns, prefs, apiName],
  );
  const references = query.data?.relationReferences;
  const members = query.data?.members;
  const records = blocked || view.error ? undefined : query.data?.records;
  const buildRows = useCallback(
    (
      rows: RecordPage['records'],
      references: RecordPage['relationReferences'],
      members: RecordPage['members'],
    ) =>
      rows.map((r) => {
        const label = recordTitle(r);
        return {
          id: r.id,
          label,
          cells: columns.map((f, i) => {
            const Display = fields[f.type].Display;
            const shown =
              f.name === 'participants' && r.event ? (
                <ParticipantsCell key={f.name} record={r} field={f} references={references} />
              ) : (
                <Display
                  key={f.name}
                  field={f}
                  value={r.fields[f.name]}
                  compact
                  textLines={density}
                  references={references}
                  members={members}
                />
              );
            const cellLabel = t`${isolate(f.label)} of ${isolate(label)}`;
            const copyValue = primaryCopyValue(f.type, r.fields[f.name]);
            if (i === 0) {
              const recordLink = (
                <RecordLink
                  key={f.name}
                  id={r.id}
                  inSheet
                  event={isEvent}
                  openIcons
                  avatar={
                    <RecordAvatar
                      id={r.id}
                      name={label}
                      object={r.object}
                      objectClass={object.class}
                    />
                  }
                >
                  {r.label && f.type !== 'links' ? shown : label}
                </RecordLink>
              );
              return copyValue ? (
                <CopyableCell key={f.name} label={cellLabel} value={copyValue} besideAction>
                  {recordLink}
                </CopyableCell>
              ) : (
                recordLink
              );
            }
            if (!writable || !isWritable(f)) {
              return copyValue ? (
                <CopyableCell key={f.name} label={cellLabel} value={copyValue}>
                  {shown}
                </CopyableCell>
              ) : (
                shown
              );
            }
            return (
              <EditableCell
                key={f.name}
                label={cellLabel}
                copyValue={copyValue}
                wide={!pickerFor(f)}
                editor={(close) => (
                  <InlineEditor
                    record={{ ...r, relationReferences: references, members }}
                    field={f}
                    onDone={close}
                  />
                )}
              >
                {shown}
              </EditableCell>
            );
          }),
        };
      }),
    [columns, writable, object.class, density, t, isEvent],
  );

  const rows = useMemo(
    () => buildRows(records ?? [], references, members),
    [buildRows, records, references, members],
  );

  // Selection belongs to one page of one view, and only to rows still shown.
  const selectionKey = `${viewKey}|${search.cursor ?? ''}`;
  const [picked, setPicked] = useState<ListSelection>(
    () => entry.restored?.picked ?? { key: selectionKey, ids: [] },
  );
  if (entry.key !== entryKey) {
    const restored = history.get(entryKey);
    setEntry({ key: entryKey, restored });
    if (restored) {
      setListFilter(restored.filter);
      setSimpleFilter(restored.simpleFilter);
      setPicked(restored.picked);
      setSettings(restored.settings);
    } else if (resetListView) {
      setSettings({ key: '', patch: {} });
      setListFilter({ key: '', text: '', open: false });
      setSimpleFilter({ key: '', text: '' });
    }
  }
  const pendingRestore = useRef<string>(undefined);
  useLayoutEffect(() => {
    pendingRestore.current = entry.restored ? entry.key : undefined;
  }, [entry]);
  useLayoutEffect(() => {
    const grid = gridElement.current;
    if (pendingRestore.current !== entryKey || query.isFetching || !records) return;
    pendingRestore.current = undefined;
    const restored = entry.restored;
    if (grid && restored?.scroll) {
      const { top, left, anchor, offset } = restored.scroll;
      const row = anchor && gridRow(grid, anchor);
      const target = row
        ? grid.scrollTop +
          row.getBoundingClientRect().top -
          grid.getBoundingClientRect().top -
          offset
        : top;
      grid.scrollTo(left, target);
    }
    if (!search.record && document.activeElement === document.body && restored?.focus) {
      if (restored.focus === 'search') {
        listSearch.current?.focus();
      } else if (grid) {
        const row = gridRow(grid, restored.focus.row);
        (row?.querySelector<HTMLElement>('[data-record-sheet-trigger]') ?? row)?.focus({
          preventScroll: true,
        });
      }
    }
  }, [entry, entryKey, query.isFetching, records, search.record]);
  const rememberPosition = useCallback(
    (grid: HTMLElement) => {
      if (pendingRestore.current === entryKey) return;
      const visit = history.get(entryKey);
      if (!visit) return;
      const top = grid.getBoundingClientRect().top;
      const firstVisible = top + (grid.querySelector('thead')?.offsetHeight ?? 0);
      const anchor = [...grid.querySelectorAll<HTMLElement>('tr[data-row]')].find(
        (row) => row.getBoundingClientRect().bottom > firstVisible,
      );
      visit.scroll = {
        top: grid.scrollTop,
        left: grid.scrollLeft,
        anchor: anchor?.dataset.row,
        offset: (anchor?.getBoundingClientRect().top ?? top) - top,
      };
    },
    [entryKey, history],
  );
  useLayoutEffect(() => {
    const previous = history.get(entryKey);
    const visit = { ...previous, filter: listFilter, simpleFilter, picked, settings };
    history.set(entryKey, visit);
    // A sheet can be opened without a scroll event in its new history entry.
    if (records && !visit.scroll && gridElement.current) rememberPosition(gridElement.current);
  }, [entryKey, history, listFilter, simpleFilter, picked, settings, rememberPosition, records]);
  const shownIds = useMemo(() => rows.map((r) => r.id), [rows]);
  const selectedIds = useMemo(
    () =>
      writable &&
      picked.key === selectionKey &&
      (!entry.restored || query.isFetchedAfterMount || !query.isFetching)
        ? shownIds.filter((id) => picked.ids.includes(id))
        : [],
    [
      entry.restored,
      picked,
      query.isFetchedAfterMount,
      query.isFetching,
      selectionKey,
      shownIds,
      writable,
    ],
  );
  const selectRows = useCallback(
    (ids: string[]) => setPicked({ key: selectionKey, ids }),
    [selectionKey],
  );
  const selection = useMemo<GridSelection | undefined>(() => {
    if (!writable || simple) return undefined;
    const selected = new Set(selectedIds);
    return {
      selected,
      onToggle: (id) =>
        selectRows(selected.has(id) ? selectedIds.filter((x) => x !== id) : [...selectedIds, id]),
      onToggleAll: () => selectRows(selectedIds.length === shownIds.length ? [] : shownIds),
    };
  }, [writable, simple, selectedIds, shownIds, selectRows]);

  // A phone has no room for the sheet: records open as a full page there.
  const openRow = useCallback(
    (id: string) => void (phone ? navigate(recordPage(id, isEvent)) : setSearch({ record: id })),
    [phone, isEvent, navigate, setSearch],
  );
  // Deleted from a menu or the bar: unselect them, and close the sheet on one.
  const onGone = useCallback(
    (ids: string[]) => {
      selectRows(selectedIds.filter((id) => !ids.includes(id)));
      if (search.record && ids.includes(search.record)) void setSearch({ record: undefined });
    },
    [selectRows, selectedIds, search.record, setSearch],
  );
  // The table's page, or what a grouped table's sections, a board's columns
  // or a calendar's month loaded. Those keep events raw: add their values.
  const byId = useMemo(() => new Map(records?.map((r) => [r.id, r])), [records]);
  const loaded = useLoadedRecord(object.nameSingular);
  const lookup = useCallback(
    (id: string) => {
      const record = byId.get(id) ?? loaded(id);
      return record && isEvent ? withEventValues(record) : record;
    },
    [byId, loaded, isEvent],
  );
  const fieldFor = useCallback(
    (column: string) => columns.find((f) => f.name === column),
    [columns],
  );
  // The right-click menu and the bar for selected rows share one host and
  // read the same actions (spec §2).
  const actions = useActionHost({ onGone, openRecord: openRow });
  const menu = useRecordMenu({
    object,
    lookup,
    // Only an ungrouped table selects rows; only tables have cells (`data-column`).
    selection:
      selection && kind === 'table' && !grouped
        ? { ids: selectedIds, select: selectRows }
        : undefined,
    fieldFor,
    host: actions.host,
  });
  const barTarget = useMemo(
    () => ({
      records: selectedIds.map(lookup).filter((r): r is NonNullable<typeof r> => !!r),
      object,
    }),
    [selectedIds, lookup, object],
  );
  const barActions = useRecordActions(
    selectedIds.length && kind === 'table' ? barTarget : null,
    actions.host,
  );

  const saveView = useSaveView(object);
  const update = useMutation({
    mutationFn: ({ id, change }: { id: string; change: UpdateViewInput }) => saveView(id, change),
    onError: (error) => setError(operationFailure(error)),
  });
  const editVersion = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a delayed save must not reset a newer edit or another view.
  useLayoutEffect(() => {
    editVersion.current++;
  }, [settingsKey, settings, search.filter, search.sort]);

  function amend(patch: UpdateViewInput) {
    if (patch.groupBy !== undefined && patch.groupBy !== active?.groupBy) {
      patch = { hiddenGroups: null, granularity: null, hideEmptyGroups: null, ...patch };
    }
    if (patch.granularity !== undefined && patch.granularity !== active?.granularity)
      patch = { hiddenGroups: null, ...patch };
    const { sort, ...settingsPatch } = patch;
    if (Object.keys(settingsPatch).length)
      setSettings({ key: settingsKey, patch: { ...overrides, ...settingsPatch } });
    if (sort === undefined && !search.cursor) return;
    void setSearch({
      cursor: undefined,
      ...(sort !== undefined
        ? { sort: sortParam(sort?.length ? JSON.stringify(sort) : undefined, base) }
        : {}),
    });
  }
  const agentAvailable = canStart('view', session);
  const editWithAgent = useMutation({
    mutationFn: async (id: string) => {
      const current = await api.view(id);
      const context = {
        target: { id: current.id, expectedUpdatedAt: current.updatedAt },
        definition: { object: current.object, ...viewSettings(current) },
      };
      const fence = '```';
      const chat = await newChat(
        [
          `I'd like to change my view "${current.name}" on the ${current.object} object. Use these settings as the starting point and ask me what to change.`,
          ...current.issues.map((issue) => `- ${issue}`),
          `${fence}json\n${JSON.stringify(context, null, 2)}\n${fence}`,
        ].join('\n\n'),
      );
      await navigate({ to: '/chat/$id', params: { id: chat.id } });
    },
    onError: (error) => setError(operationFailure(error)),
  });
  const onEditAgent = saved && agentAvailable ? () => editWithAgent.mutate(saved.id) : undefined;

  function savePrefs(next: ColumnPrefs) {
    if (base) return amend({ columns: next });
    setLocalPrefs(next);
    if (!saveColumnPrefs(() => localStorage, workspace, name, next))
      setError(msg`Column preferences could not be saved in this browser`);
  }
  /** Changes some preferences and keeps the rest. */
  const patchPrefs = (patch: Partial<ColumnPrefs>) =>
    savePrefs({ order, widths: {}, ...prefs, ...patch });
  const saveOrder = (next: string[]) => patchPrefs({ order: next });
  const setFilter = (next: FilterParts | undefined) =>
    void setSearch({ filter: filterParam(next && encodeFilter(next), base), cursor: undefined });
  const removeCustom = (index: number) =>
    setFilter({ clauses, custom: custom.filter((_, i) => i !== index) });
  const setSort = (next: string | undefined) =>
    void setSearch({ sort: sortParam(next, base), cursor: undefined });
  const resetChanges = () => {
    setSettings({ key: '', patch: {} });
    if (draftView) return selectView(draftView.id || undefined);
    void setSearch({ filter: undefined, sort: undefined, cursor: undefined });
  };
  const keep = useMutation({
    mutationFn: async () => {
      if (!draftView || !active) return;
      const { filter, sort } = changesToSave(active, search);
      const next = { ...viewSettings(active), filter, sort };
      if (draftView.id)
        return api.updateView(draftView.id, { ...next, expectedUpdatedAt: draftView.updatedAt });
      return api.createView(objectName, { ...next, visibility: 'private' });
    },
    onSuccess: async (kept) => {
      if (!kept) return;
      await client.invalidateQueries({ queryKey: viewsKey(workspace, objectName) });
      selectView(kept.id);
    },
    onError: async (error) => {
      setError(operationFailure(error));
      if ('status' in error && error.status === 409) await draft.refetch();
    },
  });
  function saveChanges() {
    if (search.build) return;
    if (draftView) return keep.mutate();
    const patch =
      overrides.search === undefined
        ? overrides
        : { ...overrides, search: overrides.search?.trim() || null };
    if (!saved || !active) return;
    const version = editVersion.current;
    const { filter, sort } = changesToSave(active, search);
    update.mutate(
      {
        id: saved.id,
        change: {
          ...patch,
          ...(search.filter !== undefined ? { filter } : {}),
          ...(search.sort !== undefined ? { sort } : {}),
        },
      },
      {
        onSuccess: () => {
          if (version === editVersion.current) resetChanges();
        },
      },
    );
  }
  const memberName = useMemberNames(filterMemberIds(view.query.filter, object));
  const filters = clauses.map((c, i) => ({
    id: JSON.stringify(c),
    ...describeClause(
      c,
      object.fields.find((f) => f.name === c.field),
      references,
      schema.objects,
      i18n,
      memberName,
    ),
    remove: () => setFilter({ clauses: clauses.filter((_, j) => j !== i), custom }),
  }));
  const extraFilters = custom.map((part, index) => ({
    id: JSON.stringify(part),
    text: describeFilter(part, object, undefined, i18n, memberName),
    remove: () => removeCustom(index),
  }));
  const filterCount = filters.length + extraFilters.length;
  const grid = {
    label: object.labelPlural,
    lines: density,
    columns: gridColumns,
    sort: sort ? { column: sort.field, direction: sort.direction } : undefined,
    onSort: (column: string) => setSort(nextSort(view.sort, column)),
    onResize: simple
      ? undefined
      : (column: string, width: number) =>
          patchPrefs({ widths: { ...prefs?.widths, [column]: width } }),
    onReorder: simple
      ? undefined
      : (column: string, target: string) => saveOrder(moveColumn(order, column, target)),
    onOpenRow: openRow,
    selectedRow: search.record,
  };
  const nextCursor = query.data?.nextCursor;
  const previous = search.cursor ? pages[search.cursor] : undefined;

  const showSelectBar = !simple && selectedIds.length > 0 && kind === 'table';
  const canSearchList = !showSelectBar && !blocked;
  // Simple types a temporary search on top of the view's own (§5); Standard edits the view's.
  const searchText = simple ? temporaryText : filterText;
  const keepSearchOpen = simple ? !!temporaryText : !!filterText || configuredSearch;
  const searchExpanded = canSearchList && (currentFilter.open || keepSearchOpen);
  function closeListSearch() {
    setListFilter({ key: listKey, text: currentFilter.text, open: false });
  }
  const canCreate = writable && !isEvent;
  /** Opens the create form with what keeps the record in this list, then `values`. */
  function openCreate(trigger: HTMLElement, values: Record<string, unknown> = {}) {
    const reader = session.actor.type === 'user' ? session.actor.id : undefined;
    const current = client.getQueryData(membersQuery(workspace).queryKey);
    setCreateValues({ ...pinnedMembers(view.query.filter, object, reader, current), ...values });
    setCreateTrigger(trigger);
  }
  const canNavigateRows = tableReady && rows.length > 0;
  const plural = isolate(object.labelPlural);
  const singular = isolate(object.labelSingular);
  const showAll = (
    <Button
      touch
      className="text-foreground"
      onClick={() => {
        focusAfterViewRecovery.current = true;
        if (pinned === search.view) pin(null);
        selectView(undefined, { replace: true, clearRecord: true });
      }}
    >
      {t`Show all ${plural}`}
    </Button>
  );
  const entries: ShortcutEntry[] = [];
  if (canCreate) entries.push([t`New ${singular}`, 'C']);
  if (canSearchList) entries.push([t`Focus list search`, '/']);
  if (canNavigateRows) {
    entries.push([t`Next / previous record`, 'J / K'], [t`Open focused record`, 'Enter']);
    if (selection) entries.push([t`Select focused record`, 'X']);
  }
  usePageShortcuts({ label: object.labelPlural, entries });

  function openListSearch() {
    if (!searchExpanded)
      flushSync(() => setListFilter({ key: listKey, text: currentFilter.text, open: true }));
    listSearch.current?.focus();
  }
  usePageKeys((event) => {
    if (createTrigger || search.record) return;
    if (!event.repeat && event.key === 'c' && canCreate && newButton.current) {
      event.preventDefault();
      openCreate(newButton.current);
      return;
    }
    if (!event.repeat && event.key === '/' && canSearchList) {
      event.preventDefault();
      openListSearch();
      return;
    }
    if (!canNavigateRows || !list.current || !(event.target instanceof Element)) return;
    const row = event.target.closest<HTMLElement>('tr[data-row]');
    const inRow = row && list.current.contains(row);
    const id = inRow ? row.dataset.row : undefined;
    const index = shownIds.indexOf(id ?? '');
    if (event.key === 'j' || event.key === 'k') {
      const targetId = shownIds[nextIndex(event.key, index, shownIds.length)];
      if (!targetId) return;
      const target = gridRow(list.current, targetId);
      if (!target) return;
      event.preventDefault();
      const link = target.querySelector<HTMLElement>('[data-record-sheet-trigger]');
      (link ?? target).focus({ preventScroll: true });
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      return;
    }
    if (!id || index < 0 || event.repeat) return;
    if (event.key === 'x' && selection) {
      event.preventDefault();
      selection.onToggle(id);
    } else if (event.key === 'Enter' && event.target === row) {
      event.preventDefault();
      openRow(id);
    }
  });

  const searchButton = (
    <Button
      ref={searchTrigger}
      variant="ghost"
      size="icon"
      aria-label={t`Search this view`}
      aria-expanded={searchExpanded}
      shortcut="/"
      touch
      className="shrink-0 aria-expanded:bg-selection"
      tooltip={searchText ? t`Search this view · ${searchText}` : t`Search this view`}
      onClick={() => {
        if (searchExpanded && !keepSearchOpen) closeListSearch();
        else openListSearch();
      }}
    >
      <Search size={16} aria-hidden />
    </Button>
  );

  return (
    <Page
      layout="fill"
      eyebrow={simple ? undefined : isEvent ? t`Events` : t`Records`}
      eyebrowLink={isEvent ? { to: '/activity' } : undefined}
      title={object.labelPlural}
      icon={<ObjectIcon name={object.nameSingular} objectClass={object.class} />}
      apiName={apiName(object.nameSingular)}
      actions={
        !isEvent ? (
          writable ? (
            <Button
              ref={newButton}
              variant="primary"
              size="small"
              shortcut="C"
              touch
              className="max-w-[50vw]"
              onClick={(event) => openCreate(event.currentTarget)}
            >
              <Plus size={14} />
              <span className="truncate">{t`New ${singular}`}</span>
            </Button>
          ) : null
        ) : (
          // Events have no New button; say why in its place (5.3).
          <LoggedByAgents />
        )
      }
    >
      {/* Agent view: what agents read about this object, under the list title. */}
      <DescriptionLine className="shrink-0 border-b border-border px-3 py-2 md:px-5">
        {agentDescription(schemaObject.description)}
      </DescriptionLine>
      {!blocked && (
        <div className="@container/view shrink-0 border-b border-border bg-muted/40 px-1 md:px-5">
          {showSelectBar ? (
            <div className="flex h-10 items-center gap-2 pointer-coarse:h-12">
              <div className="flex min-w-0 flex-1 items-center gap-1 whitespace-nowrap tabular-nums">
                <span className="min-w-20">
                  <Muted>
                    {selectedIds.length} <Trans>selected</Trans>
                  </Muted>
                </span>
                <SelectionActions
                  actions={barActions}
                  isEvent={isEvent}
                  count={selectedIds.length}
                />
              </div>
              <Button
                variant="ghost"
                size="icon"
                className="shrink-0"
                aria-label={t`Clear selection`}
                touch
                onClick={() => selectRows([])}
              >
                <X size={16} aria-hidden />
              </Button>
            </div>
          ) : (
            <fieldset className="flex min-h-10 min-w-0 items-center pt-1 @[30rem]/view:gap-1">
              <legend className="sr-only">
                <Trans>View controls</Trans>
              </legend>
              <ViewSwitcher
                key={`${workspace}:${session.actor.id}:${objectName}`}
                phone={phone}
                searchField={
                  searchExpanded ? (
                    <div
                      className={
                        phone
                          ? 'absolute inset-x-1 z-10 rounded-md bg-background not-focus-within:pointer-events-none not-focus-within:opacity-0'
                          : 'absolute end-1 z-10 w-48 rounded-md bg-background @max-[13rem]/space:not-focus-within:pointer-events-none @max-[13rem]/space:not-focus-within:opacity-0 @max-[27rem]/view:start-[calc(100%+2rem)] @max-[27rem]/view:w-24 @max-[27rem]/view:pointer-coarse:start-[calc(100%+2.75rem)] @max-[27rem]/view:pointer-coarse:w-32'
                      }
                    >
                      <Input
                        ref={listSearch}
                        type="search"
                        aria-label={t`Search this view`}
                        placeholder={t`Search`}
                        dir="auto"
                        value={searchText}
                        maxLength={200}
                        onBlur={(event) => {
                          if (!keepSearchOpen && event.relatedTarget !== searchTrigger.current)
                            closeListSearch();
                        }}
                        onFocus={() => {
                          const visit = history.get(entryKey);
                          if (visit) visit.focus = 'search';
                        }}
                        onChange={(event) => {
                          const text = event.currentTarget.value;
                          if (simple) setTemporarySearch(text);
                          else if (configuredSearch) amend({ search: text });
                          else {
                            setListFilter({ key: listKey, text, open: true });
                            if (search.cursor)
                              void setSearch({ cursor: undefined }, { replace: true });
                          }
                        }}
                        onKeyDown={(event) => {
                          if (
                            event.key !== 'Escape' ||
                            event.repeat ||
                            composing(event.nativeEvent)
                          )
                            return;
                          event.preventDefault();
                          if (!keepSearchOpen) closeListSearch();
                          searchTrigger.current?.focus();
                        }}
                      />
                    </div>
                  ) : null
                }
                object={object}
                views={views.data?.views ?? []}
                current={active}
                writable={writable}
                calendar={isEvent ? calendarLayout : undefined}
                draft={!!draftView}
                pinned={pinned}
                onPin={pin}
                details={details}
                onDetails={() => setDetailsKey(details ? null : settingsKey)}
                onSelect={(id) => {
                  if (!simple && isEvent && !active && (!id || id === 'calendar')) {
                    rememberView(workspace, objectName, id);
                    void setSearch({
                      layout: id ? 'calendar' : undefined,
                      cursor: undefined,
                      month: undefined,
                    });
                  } else selectView(id || undefined);
                }}
                onNew={() => setViewDialog('new')}
                newWithAgent={agentAvailable}
                onEdit={() => setViewDialog('edit')}
                onEditAgent={onEditAgent}
                onDelete={() => setViewDialog('delete')}
              />
              {simple ? (
                <>
                  {searchButton}
                  <SortMenu
                    object={object}
                    sort={sort}
                    onChange={(next) => setSort(encodeSort(next))}
                  />
                </>
              ) : (
                <ViewTools
                  filterCount={filterCount}
                  key={`${listKey}:${phone}`}
                  phone={phone}
                  buttonRef={searchTrigger}
                  openSearch={openListSearch}
                  query={filterText}
                  columnsLabel={kind === 'board' ? t`Card fields` : t`Columns and row height`}
                  optionsLabel={kind === 'board' ? t`Board options` : t`Calendar options`}
                  reserveOptions={
                    !!(writable && (views.data?.views.some((v) => v.kind !== 'table') || draftView))
                  }
                  search={searchButton}
                  filter={(mobile) => (
                    <FilterMenu
                      mobile={mobile}
                      filters={[
                        ...filters.map(({ id, field, operator, value, remove }) => ({
                          id,
                          text: [field, operator, value].filter(Boolean).join(' '),
                          remove,
                        })),
                        ...extraFilters,
                      ]}
                      clear={() => setFilter(undefined)}
                      object={object}
                      custom={custom.length > 0}
                      onEditAgent={onEditAgent}
                      onApply={(clause) => {
                        setError(undefined);
                        setFilter({ clauses: addClause(clauses, clause), custom });
                      }}
                      onError={setError}
                    />
                  )}
                  sort={(mobile) => (
                    <SortMenu
                      mobile={mobile}
                      object={object}
                      sort={sort}
                      onChange={(next) => setSort(encodeSort(next))}
                    />
                  )}
                  columns={
                    kind !== 'calendar'
                      ? (mobile) => (
                          <ColumnsMenu
                            mobile={mobile}
                            kind={kind}
                            object={object}
                            columns={columns}
                            order={order}
                            onChange={saveOrder}
                            onReset={() =>
                              savePrefs({ order: defaultColumnOrder(object), widths: {} })
                            }
                            rowHeight={
                              kind === 'table'
                                ? {
                                    value: density,
                                    onChange: (next) => {
                                      setDensity(next);
                                      saveRowDensity(() => localStorage, workspace, name, next);
                                    },
                                  }
                                : undefined
                            }
                          />
                        )
                      : undefined
                  }
                  options={
                    writable && active && active.kind !== 'table'
                      ? (mobile) => (
                          <ViewOptions
                            mobile={mobile}
                            object={object}
                            view={active}
                            onChange={amend}
                          />
                        )
                      : undefined
                  }
                />
              )}
            </fieldset>
          )}
          {!simple && temporaryText && !showSelectBar && (
            <search
              aria-label={t`Search list`}
              className="flex min-w-0 flex-wrap items-center gap-2 px-2 py-2"
            >
              <div className="min-w-0 flex-1 sm:max-w-80 pointer-coarse:[&_input]:min-h-11 pointer-coarse:[&_input]:text-base">
                <Input
                  type="search"
                  dir="auto"
                  aria-label={t`Additional search`}
                  placeholder={t`Search`}
                  value={temporaryText}
                  maxLength={200}
                  onFocus={() => {
                    const visit = history.get(entryKey);
                    if (visit) visit.focus = 'search';
                  }}
                  onChange={(event) => setTemporarySearch(event.currentTarget.value)}
                />
              </div>
            </search>
          )}
          {/* Like Standard's chips: a saved view's own filters stay out of the toolbar. */}
          {simple && (!active || filtersChanged) && (filterText.trim() || filterCount > 0) && (
            <SimpleFilterSummary
              filter={view.query.filter}
              object={object}
              search={filterText}
              onClear={() => {
                // Back to the view as saved: no link filter, unsaved search or temporary search.
                setListFilter({ key: listKey, text: '', open: false });
                setSimpleFilter({ key: listKey, text: '' });
                setSettings({ key: '', patch: {} });
                selectView(search.view ?? (calendarLayout ? 'calendar' : undefined));
              }}
            />
          )}
          {!simple && (
            <div className="flex min-w-0 flex-wrap items-center gap-2 py-1 empty:hidden">
              {(!active || details || changed) && (
                <>
                  {filters.map(({ id, remove, ...chip }) => (
                    <FilterChip key={id} {...chip} onRemove={remove} />
                  ))}
                  {filterCount > 1 ? (
                    <Button variant="ghost" size="small" onClick={() => setFilter(undefined)}>
                      <Trans>Clear filters</Trans>
                    </Button>
                  ) : null}
                </>
              )}
              {changed ? (
                <>
                  <Button variant="ghost" size="small" onClick={resetChanges}>
                    <Trans>Reset</Trans>
                  </Button>
                  {writable && !view.error && !search.build ? (
                    <Button
                      size="small"
                      disabled={keep.isPending || update.isPending}
                      onClick={saveChanges}
                      tooltip={
                        saved?.visibility === 'workspace'
                          ? t`Save changes for everyone`
                          : t`Save changes to this view`
                      }
                    >
                      <Save size={14} />
                      <Trans>Save view</Trans>
                    </Button>
                  ) : null}
                </>
              ) : !saved && writable && (effective.filter || effective.sort) ? (
                <Button variant="ghost" size="small" onClick={() => setViewDialog('new')}>
                  <BookmarkPlus size={14} />
                  <Trans>Save as view…</Trans>
                </Button>
              ) : null}
            </div>
          )}
        </div>
      )}
      {!simple && !blocked && (active ? details : custom.length > 0) && (
        <div className="max-h-40 overflow-auto border-b border-border px-4 py-2">
          {active && (
            <p className="mb-1 text-xs text-muted-foreground">
              <Trans>Remove a setting to preview the change.</Trans>{' '}
              {writable ? t`Save the view to keep it or reset to undo.` : t`Reset to undo.`}
            </p>
          )}
          {active ? (
            <SettingsSummary
              view={{ ...active, sort: view.query.sort ?? null }}
              object={object}
              change={amend}
              filters={extraFilters}
            />
          ) : (
            custom.map((part, index) => (
              <FilterChip
                key={JSON.stringify(part)}
                field={describeFilter(part, object, undefined, i18n, memberName)}
                value=""
                onRemove={() => removeCustom(index)}
              />
            ))
          )}
        </div>
      )}
      {search.build && preparedView && (
        <Inset>
          <Link
            to="/builds/$workspaceId/$draftId"
            params={{ workspaceId: workspace, draftId: search.build }}
          >
            <Trans>Review and save this view</Trans>
          </Link>
        </Inset>
      )}
      {savedViewError ? (
        <Inset>
          <QueryError
            error={savedViewError}
            title={
              staleView ? t`Couldn’t refresh this saved view` : t`Couldn’t load this saved view`
            }
            stale={staleView ? t`Using the last loaded view settings.` : undefined}
            retry={() => {
              if (!staleView) focusAfterViewRecovery.current = true;
              void views.refetch();
            }}
            retrying={views.isFetching}
          >
            {staleView ? null : showAll}
          </QueryError>
        </Inset>
      ) : null}
      {missingView ? (
        <Inset>
          <Notice>
            <p className="font-semibold text-foreground">
              <Trans>Saved view unavailable</Trans>
            </p>
            <p className="mt-1">
              <Trans>It was deleted or is no longer shared with you.</Trans>
            </p>
            <div className="mt-3">{showAll}</div>
          </Notice>
        </Inset>
      ) : error ||
        view.error ||
        (!blocked && (query.error || active?.issues.length)) ||
        brokenDraft ? (
        <Inset>
          {error || view.error ? (
            <Notice error onDismiss={error ? () => setError(undefined) : undefined}>
              {error ? i18n._(error) : view.error}
            </Notice>
          ) : null}
          {!blocked && active?.issues.length ? (
            <Notice>
              <Trans>
                Some saved view fields are no longer available. Review the view settings.
              </Trans>
            </Notice>
          ) : null}
          {brokenDraft ? (
            draftQuery.error ? (
              <QueryError
                error={draftQuery.error}
                title={t`Couldn’t load this draft view`}
                retry={() => {
                  focusAfterViewRecovery.current = true;
                  void draftQuery.refetch();
                }}
                retrying={draftQuery.isFetching}
              >
                {showAll}
              </QueryError>
            ) : (
              <Notice error>
                {draft.data && !draft.data.ok
                  ? t`The draft contains invalid settings. Review the highlighted fields and ask the agent to correct the draft.`
                  : t`This draft is unavailable.`}
                <div className="mt-3">{showAll}</div>
              </Notice>
            )
          ) : null}
          {!blocked && !view.error && query.error ? (
            <QueryError
              error={query.error}
              title={query.data ? t`Couldn’t refresh ${plural}` : t`Couldn’t load ${plural}`}
              stale={query.data ? t`Showing the last loaded results.` : undefined}
              retry={() => void query.refetch()}
              retrying={query.isFetching}
            />
          ) : null}
        </Inset>
      ) : null}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: observes focus on the grid controls for Back restoration. */}
      <div
        ref={list}
        className="contents"
        {...menu.handlers}
        onFocus={(event) => {
          const visit = history.get(entryKey);
          const row = event.target.closest<HTMLElement>('tr[data-row]')?.dataset.row;
          if (visit && row) visit.focus = { row };
        }}
      >
        {resolving ? (
          <Inset>
            <Loading>
              <Trans>Loading view…</Trans>
            </Loading>
          </Inset>
        ) : blocked || view.error ? null : active?.kind === 'board' ? (
          <BoardView
            object={object}
            view={active}
            search={input.search}
            filter={view.query.filter}
            sort={view.query.sort}
            order={prefs?.order}
            writable={writable}
            selected={search.record}
            onOpen={openRow}
            onAdd={canCreate ? (values, trigger) => openCreate(trigger, values) : undefined}
            onChangeView={amend}
          />
        ) : active?.kind === 'calendar' || calendarLayout ? (
          <CalendarView
            object={object}
            view={active ?? occurred}
            search={input.search}
            filter={view.query.filter}
            sort={view.query.sort}
            month={search.month}
            writable={writable}
            selected={search.record}
            onOpen={openRow}
            onMonth={(month) => void setSearch({ month })}
            onChangeView={amend}
          />
        ) : kind !== 'table' ? null : grouped && active ? (
          <GroupedTable
            key={JSON.stringify([active.id, active.groupBy, active.granularity])}
            object={object}
            view={active}
            input={input}
            render={(pages) => (
              <DataGrid
                {...grid}
                rows={pages.flatMap((page) =>
                  buildRows(
                    isEvent ? page.records.map(withEventValues) : page.records,
                    page.relationReferences,
                    page.members,
                  ),
                )}
              />
            )}
          />
        ) : query.isPending && !search.cursor ? (
          <Inset>
            <Loading>{t`Loading ${plural}…`}</Loading>
          </Inset>
        ) : rows.length ? (
          <DataGrid
            {...grid}
            ref={gridElement}
            onScroll={(event) => rememberPosition(event.currentTarget)}
            rows={rows}
            selection={selection}
            keyboardRows
          />
        ) : query.data && !query.error ? (
          <Inset>
            <Empty
              quiet
              title={
                search.cursor
                  ? t`No results on this page`
                  : input.search
                    ? t`No ${plural} match “${isolate(input.search)}”`
                    : base || effective.filter
                      ? t`No ${plural} match this view`
                      : t`No ${plural} yet`
              }
              description={
                search.cursor
                  ? t`Go back to see earlier results.`
                  : input.search
                    ? t`Try a different search.`
                    : base || effective.filter
                      ? simple
                        ? t`Choose another view or show all records.`
                        : t`Adjust the filters or switch views.`
                      : isEvent
                        ? t`Ask your agent to log ${plural}.`
                        : canCreate
                          ? t`Choose New ${singular} to add your first one.`
                          : t`Ask your agent to add ${plural}.`
              }
              action={
                (simple ? temporaryText : input.search) ? (
                  <Button
                    touch
                    variant="primary"
                    onClick={() => {
                      if (temporaryText) setTemporarySearch('');
                      else if (configuredSearch) amend({ search: '' });
                      else setListFilter({ key: listKey, text: '', open: true });
                      void setSearch({ cursor: undefined }, { replace: true });
                      listSearch.current?.focus();
                    }}
                  >
                    <Trans>Clear search</Trans>
                  </Button>
                ) : undefined
              }
            />
          </Inset>
        ) : null}
      </div>
      {tableReady && (rows.length || search.cursor || nextCursor) ? (
        <GridFooter
          end={
            search.cursor || nextCursor ? (
              <>
                <Button
                  variant="ghost"
                  size="small"
                  touch
                  disabled={!search.cursor}
                  onClick={() => void setSearch({ cursor: previous?.previous })}
                >
                  <ChevronLeft size={14} aria-hidden className="rtl:rotate-180" />
                  {search.cursor && !previous ? t`First page` : t`Previous`}
                </Button>
                <Button
                  variant="ghost"
                  size="small"
                  touch
                  disabled={!nextCursor}
                  onClick={() => {
                    if (!nextCursor) return;
                    setTrail({
                      key: viewKey,
                      pages: recordNextPage(pages, search.cursor, nextCursor),
                    });
                    void setSearch({ cursor: nextCursor });
                  }}
                >
                  <Trans>Next</Trans>
                  <ChevronRight size={14} aria-hidden className="rtl:rotate-180" />
                </Button>
              </>
            ) : undefined
          }
        >
          {query.isPending ? (
            <span role="status">{t`Loading ${plural}…`}</span>
          ) : rows.length ? (
            <bdi dir="ltr">
              {pageRange(pages, search.cursor, rows.length, PAGE_SIZE, count.data?.total, i18n)}
              {nextCursor && !count.data ? t` · more available` : ''}
            </bdi>
          ) : null}
        </GridFooter>
      ) : null}
      {createTrigger && !isEvent ? (
        <CreateRecordDialog
          object={object}
          initial={createValues}
          returnFocus={createTrigger}
          onClose={() => setCreateTrigger(null)}
          onCreated={(id) => {
            setCreateTrigger(null);
            void setSearch({ record: id });
          }}
        />
      ) : null}
      {!blocked && actions.element}
      {!blocked && (viewDialog === 'new' || (viewDialog === 'edit' && saved)) ? (
        <ViewDialog
          object={object}
          view={viewDialog === 'edit' ? saved : undefined}
          base={{
            filter: view.query.filter,
            sort: view.query.sort,
            // As the grid shows them: stored ones can name fields that are gone.
            columns: shownColumnPrefs(object, prefs),
          }}
          onClose={() => setViewDialog(null)}
          onSaved={(next) => {
            setViewDialog(null);
            if (next.id !== saved?.id) selectView(next.id);
          }}
        />
      ) : null}
      {!blocked && viewDialog === 'delete' && saved ? (
        <DeleteViewDialog
          object={object}
          view={saved}
          onClose={() => setViewDialog(null)}
          onDeleted={() => {
            if (saved.id === pinned) pin(null);
            setViewDialog(null);
            selectView(undefined, { replace: true });
          }}
        />
      ) : null}
      {!blocked && menu.element}
      {!blocked && sheet.item ? (
        <RecordSheet
          id={sheet.item}
          state={sheet.state}
          onClose={() => void setSearch({ record: undefined })}
        />
      ) : null}
    </Page>
  );
}

/**
 * Actions for the selected rows.
 */
function SelectionActions({
  actions,
  isEvent,
  count,
}: {
  actions: RecordAction[];
  isEvent: boolean;
  count: number;
}) {
  const { t } = useLingui();
  const run = actions.filter((a) => a.group === 'run');
  const rest = actions.filter((a) => a.group === 'change' || a.group === 'danger');
  return (
    <>
      {run.length ? (
        <Menu
          label={t`Run`}
          trigger={
            <Button variant="ghost" size="icon" touch aria-label={t`Run`}>
              <Play size={16} />
            </Button>
          }
        >
          <RecordActionItems actions={run} />
        </Menu>
      ) : null}
      <div className="ms-auto flex min-w-0 items-center gap-1">
        {count === 2 && isEvent ? (
          <span className="hidden @[30rem]/view:inline">
            <Muted small>
              <Trans>Events can’t be merged</Trans>
            </Muted>
          </span>
        ) : null}
        {rest.map((a) => (
          <Button
            key={a.id}
            size="icon"
            touch
            className="shrink-0 @[30rem]/view:w-24"
            aria-label={a.label}
            variant={a.destructive ? 'destructive' : undefined}
            onClick={a.run}
          >
            <a.icon size={14} />
            <span className="hidden @[30rem]/view:inline text-xs">
              {a.destructive ? t`Delete…` : t`Merge…`}
            </span>
          </Button>
        ))}
      </div>
    </>
  );
}
