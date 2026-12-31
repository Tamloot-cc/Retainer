import type { I18n } from '@lingui/core';
import { t as translate } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { ExtensionRecordButton } from '@retainer/extension';
import type { FieldView, JobRecordAction, ObjectView, PresentedRecord } from '@retainer/shared';
import { isInverseRelation, primaryCopyValue } from '@retainer/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import {
  ChevronDown,
  Combine,
  Copy,
  ExternalLink,
  History,
  Link2,
  type LucideIcon,
  MoreHorizontal,
  PanelRightOpen,
  Play,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { Fragment, type ReactNode, useCallback, useMemo, useRef, useState } from 'react';
import { canMutate, useWorkspace } from '../../api/client.js';
import { isolate } from '../../locales/format.js';
import {
  Button,
  copyText,
  Menu,
  MenuAction,
  MenuSeparator,
  PointMenu,
  type PointMenuStore,
  usePointMenu,
  usePointMenuOpening,
} from '../../ui/index.js';
import { AgentRecordStart, type AgentStart, useAgentStarts } from '../agents/record-start.js';
import { isEventColumn } from '../events/event-list.js';
import {
  ExtensionRunWatch,
  startExtensionRun,
  useExtensionButtons,
} from '../extensions/record-buttons.js';
import { JobRecordStart, useJobRecordActions } from '../jobs/record-start.js';
import { objectByName, recordTitle, useReport } from '../state.js';
import { useSimple } from '../view.js';
import { MergeDialog, MergePicker } from './merge.js';
import { BulkDeleteDialog, DeleteDialog, dropRecords, plural } from './record-actions.js';
import { FieldHistoryDialog } from './record-view.js';
import { englishI18n } from './words.js';

// One list of the actions on records (context-menu spec §2): the record's
// "…" menu, the bar for selected rows and the right-click menu all read it.

/** Groups in the order menus show them, each after a line. */
const ACTION_GROUPS = ['cell', 'open', 'run', 'change', 'danger'] as const;
type ActionGroup = (typeof ACTION_GROUPS)[number];

export type RecordAction = {
  id: string;
  label: string;
  icon: LucideIcon;
  group: ActionGroup;
  destructive?: boolean;
  extension?: boolean;
  busy?: boolean;
  /** Opens the action's dialog, or starts the run. */
  run: () => void;
};

/** What the actions are for: records of one object, and the cell right-clicked. */
export type ActionTarget = {
  records: PresentedRecord[];
  object: ObjectView | undefined;
  field?: FieldView;
};

/** A dialog an action opens, with its own copy of what it acts on. */
type HostDialog =
  | { kind: 'mergeInto'; record: PresentedRecord }
  | { kind: 'merge'; ids: [string, string] }
  | { kind: 'delete'; record: PresentedRecord; isEvent: boolean }
  | { kind: 'bulkDelete'; ids: string[]; noun: [string, string] }
  | { kind: 'jobStart'; action: JobRecordAction; recordIds: string[] }
  | { kind: 'agentStart'; start: AgentStart; record: PresentedRecord }
  | { kind: 'history'; recordId: string; field: FieldView };

/** What outlives a menu: its dialogs and the runs it started (spec §2). */
export type ActionHost = {
  open: (dialog: HostDialog) => void;
  /** Opens a record where the surface does (its sheet); none, no Open. */
  openRecord?: (id: string) => void;
  runExtension: (button: ExtensionRecordButton, recordId: string) => void;
  isExtensionRunning?: (button: ExtensionRecordButton, recordId: string) => boolean;
};

const extensionRunKey = (button: ExtensionRecordButton, recordId: string) =>
  `${button.installationId}:${button.functionId}:${recordId}`;

/** What the actions depend on besides the target: who is asking, and the buttons. */
export type ActionContext = {
  canWrite: boolean;
  jobButtons: JobRecordAction[];
  agentStarts: AgentStart[];
  extensionButtons: ExtensionRecordButton[];
  /** A record's page: its full address. */
  pageAddress: (record: PresentedRecord, isEvent: boolean) => string;
  copy: (text: string) => void;
  openTab: (address: string) => void;
};

/** What records of `object` are called, singular and plural: ['company', 'companies']. */
const nouns = (object: ObjectView | undefined, i18n: I18n): [string, string] =>
  object
    ? [isolate(object.labelSingular), isolate(object.labelPlural)]
    : [translate(i18n)`record`, translate(i18n)`records`];
const count = (n: number, object: ObjectView | undefined, i18n: I18n) =>
  plural(n, ...nouns(object, i18n));

/** A field with claims of its own: not an event's built-in column, nor the other side of a relation. */
const hasHistory = (field: FieldView) =>
  !isInverseRelation(field) && !(isEventColumn(field.name) && field.readOnly);

/** The actions on `target`, in menu order (spec §4). */
export function recordActions(
  target: ActionTarget,
  host: ActionHost,
  context: ActionContext,
  i18n: I18n = englishI18n(),
): RecordAction[] {
  const { records, object, field } = target;
  const [first] = records;
  if (!first) return [];
  const one = records.length === 1 ? first : undefined;
  const isEvent = object?.class === 'event' || records.some((r) => !!r.event);
  const ids = records.map((r) => r.id);
  const actions: RecordAction[] = [];

  if (one && field) {
    const value = primaryCopyValue(field.type, one.fields[field.name]);
    if (value)
      actions.push({
        id: 'copy-value',
        label: translate(i18n)`Copy value`,
        icon: Copy,
        group: 'cell',
        run: () => context.copy(value),
      });
    if (hasHistory(field))
      actions.push({
        id: 'field-history',
        label: translate(i18n)`History of ${isolate(field.label)}`,
        icon: History,
        group: 'cell',
        run: () => host.open({ kind: 'history', recordId: one.id, field }),
      });
  }

  if (one) {
    if (host.openRecord) {
      const openRecord = host.openRecord;
      actions.push({
        id: 'open',
        label: translate(i18n)`Open`,
        icon: PanelRightOpen,
        group: 'open',
        run: () => openRecord(one.id),
      });
    }
    actions.push(
      {
        id: 'open-tab',
        label: translate(i18n)`Open in new tab`,
        icon: ExternalLink,
        group: 'open',
        run: () => context.openTab(context.pageAddress(one, isEvent)),
      },
      {
        id: 'copy-link',
        label: translate(i18n)`Copy link`,
        icon: Link2,
        group: 'open',
        run: () => context.copy(context.pageAddress(one, isEvent)),
      },
    );
  }

  if (!context.canWrite) return actions;

  for (const action of context.jobButtons)
    actions.push({
      id: `job:${action.planId}`,
      label: one
        ? action.label
        : translate(i18n)`${action.label} on ${count(records.length, object, i18n)}`,
      icon: Play,
      group: 'run',
      run: () => host.open({ kind: 'jobStart', action, recordIds: ids }),
    });
  // An agent's work is about one record, and an extension's button takes one.
  if (one)
    for (const start of context.agentStarts)
      actions.push({
        id: `agent:${start.agentId}`,
        label: start.action.label,
        icon: Play,
        group: 'run',
        run: () => host.open({ kind: 'agentStart', start, record: one }),
      });
  if (one)
    for (const button of context.extensionButtons)
      actions.push({
        id: `extension:${button.installationId}:${button.functionId}`,
        label: button.label,
        extension: true,
        busy: host.isExtensionRunning?.(button, one.id),
        icon: Sparkles,
        group: 'run',
        run: () => host.runExtension(button, one.id),
      });

  if (!isEvent && object?.class !== 'calendar' && !first.calendar) {
    if (one)
      actions.push({
        id: 'merge',
        label: translate(i18n)`Merge a duplicate…`,
        icon: Combine,
        group: 'change',
        run: () => host.open({ kind: 'mergeInto', record: one }),
      });
    else if (records.length === 2)
      actions.push({
        id: 'merge',
        label: translate(i18n)`Merge…`,
        icon: Combine,
        group: 'change',
        run: () => host.open({ kind: 'merge', ids: ids as [string, string] }),
      });
  }

  actions.push({
    id: 'delete',
    label: one
      ? translate(i18n)`Delete…`
      : translate(i18n)`Delete ${count(records.length, object, i18n)}…`,
    icon: Trash2,
    group: 'danger',
    destructive: true,
    run: () =>
      one
        ? host.open({ kind: 'delete', record: one, isEvent })
        : host.open({ kind: 'bulkDelete', ids, noun: nouns(object, i18n) }),
  });
  return actions;
}

/** `recordActions` for this person, with the object's job, agent and extension buttons. */
export function useRecordActions(target: ActionTarget | null, host: ActionHost): RecordAction[] {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const simple = useSimple();
  const router = useRouter();
  const report = useReport();
  const objectName = target?.object?.nameSingular ?? target?.records[0]?.object ?? '';
  const jobButtons = useJobRecordActions(objectName, !!target).data?.items;
  const agentStarts = useAgentStarts(objectName, !!target);
  const extensionButtons = useExtensionButtons(objectName, !!target);
  return useMemo(() => {
    if (!target) return [];
    const actions = recordActions(
      target,
      host,
      {
        canWrite: canMutate(session),
        jobButtons: jobButtons ?? [],
        agentStarts: agentStarts ?? [],
        extensionButtons,
        pageAddress: (record, isEvent) => {
          const location = router.buildLocation({
            to: isEvent ? '/e/$id' : '/r/$id',
            params: { id: record.id },
          });
          return new URL(location.publicHref, window.location.origin).href;
        },
        copy: (text) =>
          void copyText(text).then((copied) =>
            copied
              ? report(t`Copied.`)
              : report(t`Couldn’t copy: the browser blocked the clipboard.`, { error: true }),
          ),
        openTab: (address) => window.open(address, '_blank', 'noopener'),
      },
      i18n,
    );
    return simple ? actions.filter((action) => action.id !== 'field-history') : actions;
  }, [
    target,
    host,
    session,
    jobButtons,
    agentStarts,
    extensionButtons,
    router,
    report,
    simple,
    i18n.locale,
    t,
    i18n,
  ]);
}

/** Actions as menu items, a line between groups; an empty group leaves no line. */
export function RecordActionItems({ actions }: { actions: RecordAction[] }) {
  const groups = ACTION_GROUPS.map((g) => actions.filter((a) => a.group === g)).filter(
    (list) => list.length,
  );
  return groups.map((list, i) => (
    <Fragment key={list[0]?.group}>
      {i ? <MenuSeparator /> : null}
      {list.map((a) => (
        <MenuAction key={a.id} destructive={a.destructive} disabled={a.busy} onSelect={a.run}>
          <a.icon size={14} />
          <bdi className="min-w-0 flex-1 wrap-anywhere">{a.label}</bdi>
        </MenuAction>
      ))}
    </Fragment>
  ));
}

/**
 * Holds what record actions open, so it stays after the menu closes: the
 * dialog, and the extension runs started, each watched until it ends.
 * `onGone` gets the records deleted, before their queries are
 * dropped, so the surface can leave a screen that showed one.
 */
export function useActionHost({
  onGone,
  openRecord,
}: {
  onGone?: (ids: string[]) => void;
  openRecord?: (id: string) => void;
}): { host: ActionHost; element: ReactNode } {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const report = useReport();
  const [dialog, setDialog] = useState<HostDialog | null>(null);
  const [runs, setRuns] = useState<
    { key: string; button: ExtensionRecordButton; runId?: string }[]
  >([]);
  const active = useRef(new Set<string>());
  const endRun = useCallback((key: string) => {
    active.current.delete(key);
    setRuns((list) => list.filter((run) => run.key !== key));
  }, []);

  const host = useMemo<ActionHost>(
    () => ({
      open: setDialog,
      openRecord,
      isExtensionRunning: (button, recordId) =>
        runs.some((run) => run.key === extensionRunKey(button, recordId)),
      runExtension: (button, recordId) => {
        const key = extensionRunKey(button, recordId);
        if (active.current.has(key)) return;
        active.current.add(key);
        setRuns((list) => [...list, { key, button }]);
        void startExtensionRun(button, recordId, report).then((id) => {
          if (id)
            setRuns((list) => list.map((run) => (run.key === key ? { ...run, runId: id } : run)));
          else endRun(key);
        });
      },
    }),
    [endRun, openRecord, report, runs],
  );

  const close = () => setDialog(null);
  const gone = (ids: string[]) => {
    setDialog(null);
    onGone?.(ids);
    dropRecords(client, session.workspace.id, ids);
  };
  const element = (
    <>
      {dialog?.kind === 'mergeInto' ? <MergePicker record={dialog.record} onClose={close} /> : null}
      {dialog?.kind === 'merge' ? <MergeDialog ids={dialog.ids} onClose={close} /> : null}
      {dialog?.kind === 'delete' ? (
        <DeleteDialog
          record={dialog.record}
          isEvent={dialog.isEvent}
          onClose={close}
          onGone={() => gone([dialog.record.id])}
        />
      ) : null}
      {dialog?.kind === 'bulkDelete' ? (
        <BulkDeleteDialog
          ids={dialog.ids}
          noun={dialog.noun}
          onClose={close}
          onDone={(_failed, deleted) => {
            setDialog(null);
            onGone?.(deleted);
          }}
        />
      ) : null}
      {dialog?.kind === 'history' ? (
        <FieldHistoryDialog recordId={dialog.recordId} field={dialog.field} onClose={close} />
      ) : null}
      {dialog?.kind === 'jobStart' ? (
        <JobRecordStart action={dialog.action} recordIds={dialog.recordIds} onClose={close} />
      ) : null}
      {dialog?.kind === 'agentStart' ? (
        <AgentRecordStart start={dialog.start} record={dialog.record} onClose={close} />
      ) : null}
      {runs.map((r) =>
        r.runId ? (
          <ExtensionRunWatch
            key={r.key}
            button={r.button}
            runId={r.runId}
            report={report}
            onEnd={endRun}
            runKey={r.key}
          />
        ) : null,
      )}
    </>
  );
  return { host, element };
}

/** The right-click menu for records, at the point `usePointMenu` opened it. */
function RecordContextMenu({
  store,
  targetFor,
  host,
}: {
  store: PointMenuStore<MenuSpot>;
  targetFor: (spot: MenuSpot) => ActionTarget | null;
  host: ActionHost;
}) {
  const { t, i18n } = useLingui();
  const opening = usePointMenuOpening(store);
  const spot = opening?.value;
  const target = useMemo(() => (spot ? targetFor(spot) : null), [spot, targetFor]);
  if (!opening || !target?.records.length) return null;
  const [first] = target.records;
  const label =
    target.records.length === 1 && first
      ? t`Actions for ${recordTitle(first)}`
      : t`Actions for ${count(target.records.length, target.object, i18n)}`;
  return (
    <PointMenu opening={opening} label={label} onClose={() => store.set(null)}>
      <ContextMenuItems target={target} host={host} />
    </PointMenu>
  );
}
function ContextMenuItems({ target, host }: { target: ActionTarget; host: ActionHost }) {
  return <RecordActionItems actions={useRecordActions(target, host)} />;
}

/**
 * Keep one or two actions directly available. More share a menu so a large
 * set of plans cannot crowd the timeline out of the record header.
 */
export function RecordRunButtons({ record }: { record: PresentedRecord }) {
  const { t } = useLingui();
  const { schema } = useWorkspace();
  const { host, element } = useActionHost({});
  const actions = useRecordActions(
    { records: [record], object: objectByName(schema, record.object) },
    host,
  ).filter((action) => action.group === 'run');
  const visible = actions.length > 2 ? 1 : 2;
  const more = actions.slice(visible);
  return (
    <>
      {actions.length ? (
        <div className="flex min-w-0 max-w-full items-center gap-2 @[46rem]/record:max-w-80">
          {actions.slice(0, visible).map((action) => (
            <Button
              key={action.id}
              size="small"
              touch
              title={action.label}
              aria-disabled={action.busy}
              aria-busy={action.busy}
              className="min-w-0 aria-disabled:opacity-50"
              onClick={action.run}
            >
              {action.extension ? null : <action.icon size={14} aria-hidden className="shrink-0" />}
              <bdi className="min-w-0 truncate">{action.label}</bdi>
            </Button>
          ))}
          {more.length ? (
            <Menu
              label={t`More actions`}
              align="end"
              trigger={
                <Button size="small" touch className="shrink-0">
                  <Trans>More </Trans>
                  <ChevronDown size={14} aria-hidden />
                </Button>
              }
            >
              <RecordActionItems actions={more} />
            </Menu>
          ) : null}
        </div>
      ) : null}
      {element}
    </>
  );
}

/**
 * The record's "…" menu, in the sheet and on the record page: the Change
 * and Danger actions (merge a duplicate in, delete).
 * `onGone` leaves the screen after the record is deleted;
 * `requestedId` is the ID the screen was opened with, which differs from
 * the record's after a merge.
 */
export function RecordActions({
  record,
  requestedId,
  onGone,
}: {
  record: PresentedRecord;
  requestedId: string;
  onGone: () => void;
}) {
  const { t } = useLingui();
  const { session, schema } = useWorkspace(),
    client = useQueryClient();
  // Leave first, then the host drops the record's queries and refreshes the rest.
  const { host, element } = useActionHost({
    onGone: () => {
      onGone();
      client.removeQueries({ queryKey: [session.workspace.id, 'record', requestedId] });
    },
  });
  const target = useMemo(
    () => ({ records: [record], object: objectByName(schema, record.object) }),
    [record, schema],
  );
  const actions = useRecordActions(target, host).filter(
    (a) => a.group === 'change' || a.group === 'danger',
  );
  if (!canMutate(session)) return null;
  return (
    <>
      {actions.length ? (
        <Menu
          label={t`Record actions`}
          align="end"
          trigger={
            <Button variant="ghost" size="icon" aria-label={t`Record actions`} touch>
              <MoreHorizontal size={16} />
            </Button>
          }
        >
          <RecordActionItems actions={actions} />
        </Menu>
      ) : null}
      {element}
    </>
  );
}

/** Where a right-click landed: the record's row, card or entry, and the cell's column. */
type MenuSpot = { id: string; column?: string };
const findSpot = (element: Element): MenuSpot | undefined => {
  // A card being moved (a long press picks it up) has no menu.
  if (element.closest('[data-dragging]')) return undefined;
  const row = element.closest<HTMLElement>('[data-row]')?.dataset.row;
  if (!row) return undefined;
  const column = element.closest<HTMLElement>('[data-column]')?.dataset.column;
  return column ? { id: row, column } : { id: row };
};

/**
 * The right-click menu for a surface of records (spec §3, §5): spread
 * `handlers` on it, render `element`; what it opens lives in `host`. Rows, cards and entries carry
 * `data-row` (the record ID) and cells `data-column` (the field). With
 * `selection`, right-clicking a selected row acts on every selected row,
 * and right-clicking another selects only it.
 */
export function useRecordMenu({
  object,
  lookup,
  selection,
  fieldFor,
  host,
}: {
  object: ObjectView | undefined;
  lookup: (id: string) => PresentedRecord | undefined;
  selection?: { ids: string[]; select: (ids: string[]) => void };
  fieldFor?: (column: string) => FieldView | undefined;
  host: ActionHost;
}) {
  const menu = usePointMenu(findSpot, (spot) => {
    if (selection && !selection.ids.includes(spot.id)) selection.select([spot.id]);
  });
  const selected = selection?.ids;
  const targetFor = useCallback(
    (spot: MenuSpot): ActionTarget | null => {
      const ids = selected?.includes(spot.id) ? selected : [spot.id];
      const records = ids.map(lookup).filter((r): r is PresentedRecord => !!r);
      const field = records.length === 1 && spot.column ? fieldFor?.(spot.column) : undefined;
      return records.length ? { records, object, field } : null;
    },
    [selected, lookup, fieldFor, object],
  );
  return {
    handlers: menu.handlers,
    // The menu reads the opening itself, so opening it re-renders only the menu.
    element: <RecordContextMenu store={menu.store} targetFor={targetFor} host={host} />,
  };
}

/**
 * Finds a record of `object` among the lists already loaded (a board's
 * columns, a calendar's month), for a surface that has no one list of them.
 */
export function useLoadedRecord(object: string) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const workspace = session.workspace.id;
  return useCallback(
    (id: string) => {
      for (const [, data] of client.getQueriesData<unknown>({
        queryKey: [workspace, 'records', object],
      })) {
        const pages =
          data && typeof data === 'object' && 'pages' in data
            ? (data as { pages: unknown[] }).pages
            : [data];
        for (const page of pages) {
          const found = (page as { records?: PresentedRecord[] } | undefined)?.records?.find(
            (r) => r.id === id,
          );
          if (found) return found;
        }
      }
      return undefined;
    },
    [client, workspace, object],
  );
}
