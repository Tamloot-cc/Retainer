import type { MessageDescriptor } from '@lingui/core';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  type AggregateOp,
  aggregateOps,
  type CreateViewInput,
  type ObjectView,
  SAVED_VIEW_KINDS,
  type SavedView,
  type SavedViewKind,
  type SavedViewVisibility,
  sameActor,
  type UpdateViewInput,
} from '@retainer/shared';
import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  ArrowLeft,
  ArrowRight,
  CalendarDays,
  ChevronDown,
  Ellipsis,
  ListChecks,
  Lock,
  type LucideIcon,
  MessageSquarePlus,
  Pin,
  PinOff,
  Plus,
  Settings2,
  SlidersHorizontal,
  SquareKanban,
  Table2,
  Trash2,
} from 'lucide-react';
import { useCallback, useContext, useLayoutEffect, useRef, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { fields } from '../../fields/index.js';
import { isolate } from '../../locales/format.js';
import { cn } from '../../ui/core.js';
import {
  Button,
  Checkbox,
  Dialog,
  Form,
  FormField,
  IconLabel,
  Input,
  Inset,
  Menu,
  MenuAction,
  MenuChoice,
  MenuChoices,
  MenuItem,
  MenuLabel,
  MenuLink,
  MenuList,
  MenuSeparator,
  Muted,
  Notice,
  PanelBody,
  PanelHeader,
  Popover,
  Row,
  Segmented,
  SelectMenu,
  Textarea,
} from '../../ui/index.js';
import { SAVE_SHORTCUT } from '../../ui/keyboard.js';
import { operationFailure } from '../automations/failure.js';
import { DeveloperContext, useSimple } from '../developer.js';
import type { ColumnPrefs } from './list-state.js';
import { aggregateLabel, moveColumn as moveTab } from './list-state.js';
import type { MobilePanel } from './view-tools.js';
import {
  boardGroups,
  type FieldLayout,
  KIND_LABELS,
  LAYOUT_FIELDS,
  layoutFields,
  orderedTabs,
  toggleHidden,
  ViewSaves,
  viewsKey,
} from './views-state.js';

const KIND_ICONS: Record<SavedViewKind, LucideIcon> = {
  table: Table2,
  board: SquareKanban,
  calendar: CalendarDays,
};

/** Puts what the server returned into the object's cached list of views. */
function useUpdateViews(object: ObjectView) {
  const client = useQueryClient();
  const { session } = useWorkspace();
  return (update: (views: SavedView[]) => SavedView[]) =>
    client.setQueryData<{ views: SavedView[] }>(
      viewsKey(session.workspace.id, object.nameSingular),
      (old) => old && { views: update(old.views) },
    );
}

/** Saves in flight per view, from every place that changes one. */
const inFlight = new Map<string, ViewSaves>();

/**
 * Every change to a saved view goes through here: the
 * server's copy replaces it once that copy is known to be the final one
 * (`ViewSaves`). Throws what the save threw.
 */
export function useSaveView(object: ObjectView) {
  const client = useQueryClient();
  const { session } = useWorkspace();
  const workspace = session.workspace.id;
  const objectName = object.nameSingular;
  return useCallback(
    async (id: string, change: UpdateViewInput): Promise<SavedView> => {
      const key = viewsKey(workspace, objectName);
      const replace = (update: (v: SavedView) => SavedView) =>
        client.setQueryData<{ views: SavedView[] }>(
          key,
          (old) => old && { views: old.views.map((v) => (v.id === id ? update(v) : v)) },
        );

      const saves = inFlight.get(id) ?? new ViewSaves();
      inFlight.set(id, saves);
      saves.start();
      let updated: SavedView | undefined;
      try {
        updated = await api.updateView(id, change);
        return updated;
      } finally {
        const next = saves.settle(!!updated);
        if (next !== 'wait') inFlight.delete(id);
        const reply = updated;
        if (next === 'use' && reply) replace(() => reply);
        else if (next === 'refetch') void client.invalidateQueries({ queryKey: key });
      }
    },
    [client, workspace, objectName],
  );
}

export function ViewSwitcher({
  object,
  phone,
  searchField,
  views,
  current,
  writable,
  calendar,
  pinned,
  onPin,
  onDetails,
  details,
  draft,
  onSelect,
  onNew,
  newWithAgent,
  onEdit,
  onEditAgent,
  onDelete,
}: {
  object: ObjectView;
  phone: boolean;
  searchField: React.ReactNode;
  views: SavedView[];
  current: SavedView | undefined;
  writable: boolean;
  calendar?: boolean;
  pinned: string | null;
  onPin: (id: string | null) => void;
  details: boolean;
  onDetails: () => void;
  draft: boolean;
  onSelect: (id: string) => void;
  onNew: () => void;
  /** Links to the chat's starter for a new view (chat-builds.md §5.2); false without the agent. */
  newWithAgent: boolean;
  onEdit: () => void;
  onEditAgent?: () => void;
  onDelete: () => void;
}) {
  const { t } = useLingui();
  const simple = useSimple();
  const { set: setLevel } = useContext(DeveloperContext);
  const strip = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  const [compact, setCompact] = useState(false);
  const selected = draft ? 'draft' : (current?.id ?? (calendar ? 'calendar' : ''));
  const { session } = useWorkspace();
  const orderKey = `retainer:view-order:v1:${session.workspace.id}:${session.actor.id}:${object.nameSingular}`;
  const [order, setOrder] = useState<unknown>(() => {
    try {
      return JSON.parse(localStorage.getItem(orderKey) ?? '[]');
    } catch {
      return [];
    }
  });
  const dragged = useRef<string | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const focusSelected = useRef(false);
  function choose(id: string) {
    if (id === selected) return;
    focusSelected.current = !simple;
    onSelect(id);
  }
  const allLabel = t`All ${isolate(object.labelPlural)}`;
  const available: {
    id: string;
    name: string;
    kind: SavedViewKind;
    description?: string | null;
    visibility?: SavedViewVisibility;
  }[] = [
    { id: '', name: allLabel, kind: 'table' },
    ...(calendar === undefined
      ? []
      : [{ id: 'calendar', name: t`Calendar`, kind: 'calendar' as const }]),
    ...views,
  ];
  const tabs = orderedTabs(available, order);
  const ids = tabs.map((tab) => tab.id);
  const index = ids.indexOf(selected);
  if (draft && current) tabs.push({ ...current, id: 'draft' });
  function move(from: string, to: string) {
    const next = moveTab(ids, from, to);
    if (next === ids) return;
    setOrder(next);
    try {
      localStorage.setItem(orderKey, JSON.stringify(next));
    } catch {
      /* Keep the order for this visit. */
    }
  }
  function endDrag() {
    dragged.current = null;
    setTarget(null);
  }

  // Re-measure when labels or selection change even if the outer width is fixed.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the rendered tabs determine scrollWidth.
  useLayoutEffect(() => {
    const node = strip.current;
    if (!node) return;
    if (focusSelected.current) {
      node.querySelector<HTMLButtonElement>('[aria-current]')?.focus({ preventScroll: true });
      focusSelected.current = false;
    }
    function measure() {
      if (!node) return;
      setCompact((node.parentElement?.clientWidth ?? node.clientWidth) < (phone ? 380 : 230));
      setOverflow(node.scrollWidth > node.clientWidth);
      node.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    if (node.parentElement) observer.observe(node.parentElement);
    return () => observer.disconnect();
  }, [selected, views, compact, phone, order, simple]);
  const choices = (
    <MenuChoices value={selected} onChange={choose}>
      {tabs.map((tab) => (
        <MenuChoice
          key={tab.id}
          value={tab.id}
          end={
            tab.id === pinned ? (
              <Pin size={13} />
            ) : tab.visibility === 'private' ? (
              <Lock size={13} />
            ) : undefined
          }
        >
          <IconLabel icon={KIND_ICONS[tab.kind]}>{tab.name}</IconLabel>
        </MenuChoice>
      ))}
    </MenuChoices>
  );
  if (simple) {
    const currentTab = tabs.find((tab) => tab.id === selected);
    const name = currentTab?.name ?? allLabel;
    return (
      <div className="flex min-w-0 flex-1 items-center px-2 py-1">
        <Menu
          label={t`Saved views`}
          trigger={
            <Button
              variant="outline"
              size="small"
              touch
              aria-label={t`View: ${name}`}
              className="min-w-0 max-w-full gap-2"
            >
              <bdi className="truncate">{name}</bdi>
              <ChevronDown size={14} className="shrink-0" aria-hidden />
            </Button>
          }
        >
          {choices}
          {writable && <MenuSeparator />}
          {onEditAgent && (
            <MenuAction onSelect={onEditAgent}>
              <MessageSquarePlus size={14} /> <Trans>Edit with the agent</Trans>
            </MenuAction>
          )}
          {writable &&
            (newWithAgent ? (
              <MenuLink>
                <Link to="/chat" search={{ new: 'view', object: object.nameSingular }}>
                  <MessageSquarePlus size={14} /> <Trans>Ask Chat to create a view</Trans>
                </Link>
              </MenuLink>
            ) : (
              <MenuAction onSelect={() => setLevel('off')}>
                <Trans>Create a view in Standard</Trans>
              </MenuAction>
            ))}
        </Menu>
      </div>
    );
  }
  return (
    <div className="relative flex min-w-0 flex-1 items-center self-end">
      <div
        ref={strip}
        className={cn(
          'flex min-w-0 items-center overflow-x-auto [scrollbar-width:none]',
          compact && 'w-full max-w-[240px]',
        )}
      >
        {/* Max-content keeps equal tracks sized to the longest tab even when the strip scrolls. */}
        <div
          className={
            compact ? 'w-full' : 'grid w-max shrink-0 grid-flow-col auto-cols-[minmax(168px,1fr)]'
          }
        >
          {tabs.map((tab) => {
            const active = selected === tab.id;
            if (compact && !active) return null;
            const Icon = pinned === tab.id ? Pin : KIND_ICONS[tab.kind];
            const label = active ? t`View: ${tab.name}` : tab.name;
            const button = (
              <Button
                variant="ghost"
                size="small"
                touch
                key={tab.id}
                draggable={!compact && tab.id !== 'draft' && ids.length > 1}
                onDragStart={(event) => {
                  dragged.current = tab.id;
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', tab.name);
                }}
                onDragOver={(event) => {
                  if (dragged.current === null || tab.id === 'draft') return;
                  event.preventDefault();
                  setTarget(tab.id);
                }}
                onDrop={(event) => {
                  if (dragged.current === null || tab.id === 'draft') return;
                  event.preventDefault();
                  move(dragged.current, tab.id);
                  endDrag();
                }}
                onDragEnd={endDrag}
                aria-current={active ? 'page' : undefined}
                aria-label={label}
                tooltip={[
                  tab.name,
                  tab.description,
                  tab.visibility === 'private' ? t`Only you` : '',
                  pinned === tab.id ? t`Pinned default` : '',
                  active ? t`View menu` : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
                className={cn(
                  'h-9 md:h-9 min-w-0 max-w-[240px] gap-1.5 rounded-b-none rounded-t-lg border border-transparent px-3 focus-visible:-outline-offset-2',
                  active &&
                    'border-border border-b-transparent bg-background text-foreground [&>svg:first-child]:text-primary',
                  target === tab.id && 'ring-2 ring-inset ring-primary',
                  compact && 'w-full px-1.5 @max-[23rem]/view:gap-1',
                )}
                onClick={active ? undefined : () => choose(tab.id)}
              >
                <Icon size={14} aria-hidden className={!phone && compact ? 'hidden' : undefined} />
                <span className="truncate">{tab.name}</span>
                {tab.visibility === 'private' && (
                  <Lock
                    size={11}
                    aria-hidden
                    className={!phone && compact ? 'hidden' : undefined}
                  />
                )}
                <ChevronDown size={13} aria-hidden className={active ? undefined : 'invisible'} />
              </Button>
            );
            if (!active) return button;
            return (
              <Menu openOnClick key={tab.id} label={t`View actions`} trigger={button}>
                <div className="px-2 py-1 text-xs text-muted-foreground wrap-anywhere">
                  {tab.name}
                </div>
                {!draft && (
                  <MenuAction onSelect={() => onPin(pinned === selected ? null : selected)}>
                    {pinned === selected ? <PinOff size={14} /> : <Pin size={14} />}
                    {pinned === selected ? t`Unpin default view` : t`Pin as default`}
                  </MenuAction>
                )}
                {!draft && ids.length > 1 && (
                  <>
                    <MenuAction
                      disabled={index <= 0}
                      onSelect={() => move(selected, ids[index - 1] ?? selected)}
                    >
                      <ArrowLeft size={14} className="rtl:rotate-180" />
                      <Trans>Move earlier</Trans>
                    </MenuAction>
                    <MenuAction
                      disabled={index < 0 || index >= ids.length - 1}
                      onSelect={() => move(selected, ids[index + 1] ?? selected)}
                    >
                      <ArrowRight size={14} className="rtl:rotate-180" />
                      <Trans>Move later</Trans>
                    </MenuAction>
                  </>
                )}
                {current && (
                  <MenuAction onSelect={onDetails}>
                    <ListChecks size={14} />
                    {details ? t`Hide view settings` : t`Show view settings`}
                  </MenuAction>
                )}
                {onEditAgent && (
                  <MenuAction onSelect={onEditAgent}>
                    <MessageSquarePlus size={14} />
                    <Trans>Edit with the agent</Trans>
                  </MenuAction>
                )}
                {current && writable && !draft && (
                  <>
                    <MenuAction onSelect={onEdit}>
                      <Settings2 size={14} />
                      <Trans>Edit view…</Trans>
                    </MenuAction>
                    <MenuAction destructive onSelect={onDelete}>
                      <Trash2 size={14} />
                      <Trans>Delete view…</Trans>
                    </MenuAction>
                  </>
                )}
                {(compact || (phone && overflow)) && tabs.length > 1 && (
                  <>
                    <MenuSeparator />
                    {choices}
                  </>
                )}
              </Menu>
            );
          })}
        </div>
      </div>
      {overflow && !phone && !compact && (
        <Menu
          label={t`Views`}
          trigger={
            <Button
              variant="ghost"
              size="icon"
              touch
              className="shrink-0"
              aria-label={t`All views`}
            >
              <Ellipsis size={16} />
            </Button>
          }
        >
          {choices}
        </Menu>
      )}
      {writable && <AddView object={object} onNew={onNew} agent={newWithAgent} />}
      <div
        className={
          phone
            ? 'contents'
            : '@container/space relative flex h-9 flex-1 items-center pointer-coarse:h-11'
        }
      >
        {searchField}
      </div>
    </div>
  );
}

function AddView({
  object,
  onNew,
  agent,
}: {
  object: ObjectView;
  onNew: () => void;
  agent: boolean;
}) {
  const { t } = useLingui();
  return (
    <Menu
      label={t`Add view`}
      trigger={
        <Button
          variant="ghost"
          size="icon"
          touch
          className="shrink-0 rounded-b-none rounded-t-lg"
          aria-label={t`Add view`}
        >
          <Plus size={16} />
        </Button>
      }
    >
      <MenuAction onSelect={onNew}>
        <Plus size={14} />
        <Trans>New view…</Trans>
      </MenuAction>
      {agent && (
        <MenuLink>
          <Link to="/chat" search={{ new: 'view', object: object.nameSingular }}>
            <MessageSquarePlus size={14} />
            <Trans>Ask the agent to create a view…</Trans>
          </Link>
        </MenuLink>
      )}
    </Menu>
  );
}

/** A field to group a board by, or to place a calendar by. */
function FieldChoice({
  object,
  kind,
  value,
  onChange,
}: {
  object: ObjectView;
  kind: FieldLayout;
  value: string;
  onChange: (name: string) => void;
}) {
  const { t, i18n } = useLingui();
  const options = layoutFields(object, kind).map((f) => ({
    value: f.name,
    label: f.label,
    content: <IconLabel icon={fields[f.type].icon}>{f.label}</IconLabel>,
  }));
  return (
    <SelectMenu
      label={i18n._(LAYOUT_FIELDS[kind].label)}
      fill
      value={value || null}
      placeholder={t`Choose a field`}
      options={options}
      onChange={onChange}
    />
  );
}

/** A board or calendar without its field (never set, or removed): says so and offers one. */
export function MissingLayoutField({
  object,
  view,
  kind,
  writable,
  onChoose,
}: {
  object: ObjectView;
  view: SavedView;
  kind: FieldLayout;
  writable: boolean;
  onChoose: (field: string) => void;
}) {
  const { i18n } = useLingui();
  const simple = useSimple();
  const { set: setLevel } = useContext(DeveloperContext);
  const layout = LAYOUT_FIELDS[kind];
  return (
    <Inset>
      <Notice>
        {view[layout.setting] === null ? i18n._(layout.removed) : ''}
        {i18n._(layout.prompt)}
      </Notice>
      {writable ? (
        simple ? (
          <Button touch onClick={() => setLevel('off')}>
            <Trans>Fix view in Standard</Trans>
          </Button>
        ) : (
          <FieldChoice object={object} kind={kind} value="" onChange={onChoose} />
        )
      ) : simple ? (
        <Notice>
          <Trans>Ask a workspace editor to update this view.</Trans>
        </Notice>
      ) : null}
    </Inset>
  );
}

/**
 * Creates a view from what the list shows now (filter, sort, columns), or
 * edits a view's name, layout, field and who can see it.
 */
export function ViewDialog({
  object,
  view,
  base,
  onClose,
  onSaved,
}: {
  object: ObjectView;
  /** The view to edit; without it, a new one is made. */
  view?: SavedView;
  /** What a new view starts with. */
  base: { filter?: Record<string, unknown>; sort?: CreateViewInput['sort']; columns?: ColumnPrefs };
  onClose: () => void;
  onSaved: (view: SavedView) => void;
}) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const updateViews = useUpdateViews(object);
  const saveView = useSaveView(object);
  const [description, setDescription] = useState(view?.description ?? '');
  const [name, setName] = useState(view?.name ?? ''),
    [kind, setKind] = useState<SavedViewKind>(view?.kind ?? 'table'),
    // The field each layout would use, kept while switching between them.
    [picked, setPicked] = useState<Record<FieldLayout, string>>(() => {
      const boardFields = layoutFields(object, 'board');
      return {
        board:
          boardFields.find((field) => field.name === view?.groupBy)?.name ??
          boardFields[0]?.name ??
          '',
        calendar: view?.dateField ?? layoutFields(object, 'calendar')[0]?.name ?? '',
      };
    }),
    [visibility, setVisibility] = useState<SavedViewVisibility>(view?.visibility ?? 'workspace'),
    [error, setError] = useState<MessageDescriptor>(),
    [busy, setBusy] = useState(false);
  const ownsIt = !view || sameActor(view.createdBy, session.actor);
  // Creating a view or changing who can see it takes the visible button.
  const savesByKey = !!view && (!ownsIt || visibility === view.visibility);
  const fieldKind = kind === 'table' ? undefined : kind;
  const layout = fieldKind && LAYOUT_FIELDS[fieldKind];
  const candidates = fieldKind ? layoutFields(object, fieldKind) : [];
  const missing =
    fieldKind && layout && !picked[fieldKind]
      ? candidates.length
        ? i18n._(layout.choose)
        : layout.none(isolate(object.labelPlural), i18n)
      : '';

  async function save() {
    if (busy || missing || !name.trim()) return;
    setBusy(true);
    setError(undefined);
    const shape = {
      kind,
      ...(fieldKind && layout ? { [layout.setting]: picked[fieldKind] } : {}),
    };
    try {
      if (view) {
        onSaved(
          await saveView(view.id, {
            name: name.trim(),
            description: description.trim() || null,
            ...shape,
            ...(view.kind === 'board' && kind === 'table' ? { groupBy: null } : {}),
            // Hidden columns belong to the field they were hidden under.
            ...(kind === 'board' && picked.board !== view.groupBy ? { hiddenGroups: null } : {}),
            ...(ownsIt && visibility !== view.visibility ? { visibility } : {}),
          }),
        );
        return;
      }
      const created = await api.createView(object.nameSingular, {
        name: name.trim(),
        description: description.trim() || null,
        visibility,
        ...shape,
        ...(base.filter ? { filter: base.filter } : {}),
        ...(base.sort?.length ? { sort: base.sort } : {}),
        ...(base.columns ? { columns: base.columns } : {}),
      });
      updateViews((views) => [...views, created]);
      onSaved(created);
    } catch (e) {
      setError(operationFailure(e));
      setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={view ? t`Edit view` : t`New view`}
      description={
        view
          ? undefined
          : t`Saves the filter, sort and columns on screen now, so anyone can come back to them.`
      }
    >
      <Form onSubmit={() => void save()} autoFocus shortcut={savesByKey ? 's' : undefined}>
        <FormField label={t`Name`}>
          <Input
            aria-label={t`Name`}
            value={name}
            maxLength={100}
            placeholder={t`Open ${isolate(object.labelPlural)}`}
            onChange={(e) => setName(e.target.value)}
          />
        </FormField>
        <FormField label={t`Description`}>
          <Textarea
            aria-label={t`Description`}
            value={description}
            maxLength={500}
            onChange={(event) => setDescription(event.target.value)}
          />
        </FormField>
        <FormField label={t`Layout`}>
          <Segmented
            label={t`Layout`}
            value={kind}
            options={SAVED_VIEW_KINDS.map((k) => {
              const Icon = KIND_ICONS[k];
              return { value: k, label: i18n._(KIND_LABELS[k]), icon: <Icon size={13} /> };
            })}
            onChange={setKind}
          />
        </FormField>
        {fieldKind && layout ? (
          <FormField
            label={i18n._(layout.label)}
            hint={i18n._(layout.hint)}
            error={!candidates.length ? missing : undefined}
          >
            {candidates.length ? (
              <FieldChoice
                object={object}
                kind={fieldKind}
                value={picked[fieldKind]}
                onChange={(field) => setPicked((p) => ({ ...p, [fieldKind]: field }))}
              />
            ) : null}
          </FormField>
        ) : null}
        <FormField
          label={t`Who can see it`}
          hint={ownsIt ? undefined : t`Only the person who made this view can change this`}
        >
          {ownsIt ? (
            <Segmented
              label={t`Who can see it`}
              value={visibility}
              options={[
                { value: 'workspace', label: t`Everyone in the workspace` },
                { value: 'private', label: t`Only me`, icon: <Lock size={12} /> },
              ]}
              onChange={setVisibility}
            />
          ) : (
            <Muted>
              {visibility === 'private' ? t`Only its creator` : t`Everyone in the workspace`}
            </Muted>
          )}
        </FormField>
        {error ? <Notice error>{i18n._(error)}</Notice> : null}
        <Row>
          <Button
            type="submit"
            variant="primary"
            shortcut={savesByKey ? SAVE_SHORTCUT : null}
            disabled={busy || !!missing || !name.trim()}
          >
            {busy ? t`Saving…` : view ? t`Save` : t`Create view`}
          </Button>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            <Trans>Cancel</Trans>
          </Button>
        </Row>
      </Form>
    </Dialog>
  );
}

export function DeleteViewDialog({
  object,
  view,
  onClose,
  onDeleted,
}: {
  object: ObjectView;
  view: SavedView;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const { t, i18n } = useLingui();
  const updateViews = useUpdateViews(object);
  const [error, setError] = useState<MessageDescriptor>(),
    [busy, setBusy] = useState(false);
  async function remove() {
    setBusy(true);
    try {
      await api.deleteView(view.id);
      updateViews((views) => views.filter((v) => v.id !== view.id));
      onDeleted();
    } catch (e) {
      setError(operationFailure(e));
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t`Delete “${isolate(view.name)}”?`}
      description={
        view.visibility === 'workspace'
          ? t`The ${isolate(object.labelPlural)} stay as they are; only this view goes, for everyone in the workspace.`
          : t`The ${isolate(object.labelPlural)} stay as they are; only this view goes.`
      }
    >
      {error ? <Notice error>{i18n._(error)}</Notice> : null}
      <Row>
        <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
          {busy ? t`Deleting…` : t`Delete view`}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={onClose}>
          <Trans>Cancel</Trans>
        </Button>
      </Row>
    </Dialog>
  );
}

/** Ops that read well over a column of numbers, for a board column's header. */
const HEADER_OPS: AggregateOp[] = ['sum', 'avg', 'min', 'max'];

/** A board's or calendar's settings: its field, and for a board its columns and their total. */
export function ViewOptions({
  mobile,
  object,
  view,
  onChange,
}: {
  object: ObjectView;
  view: SavedView;
  mobile?: MobilePanel;
  onChange: (change: UpdateViewInput) => void;
}) {
  const { t, i18n } = useLingui();
  const group = object.fields.find((f) => f.name === view.groupBy);
  // Every column the board has, hidden ones included.
  const columns = group?.type === 'select' ? boardGroups(group, i18n) : undefined;
  // The fields that add up: number and money.
  const totals = object.fields
    .filter((f) => aggregateOps(f).includes('sum'))
    .flatMap((f) =>
      HEADER_OPS.map((op) => ({
        value: `${f.name}:${op}`,
        label: t`${aggregateLabel(f, op, i18n)} of ${f.label}`,
      })),
    );
  return (
    <Popover
      label={t`${i18n._(KIND_LABELS[view.kind])} options`}
      align="end"
      trigger={
        <Button
          variant="ghost"
          size="icon"
          touch
          aria-label={t`${i18n._(KIND_LABELS[view.kind])} options`}
        >
          <SlidersHorizontal size={16} />
        </Button>
      }
      {...mobile}
    >
      <PanelHeader title={t`${i18n._(KIND_LABELS[view.kind])} options`} />
      <PanelBody>
        {view.kind === 'board' ? (
          <>
            <FormField label={t`Group by`}>
              <FieldChoice
                object={object}
                kind="board"
                value={view.groupBy ?? ''}
                onChange={(groupBy) => onChange({ groupBy, hiddenGroups: null })}
              />
            </FormField>
            <FormField label={t`Column total`}>
              <SelectMenu
                label={t`Column total`}
                fill
                value={
                  view.groupAggregate
                    ? `${view.groupAggregate.field}:${view.groupAggregate.op}`
                    : 'none'
                }
                options={[{ value: 'none', label: t`Count only` }, ...totals]}
                onChange={(next) => {
                  if (next === 'none') return onChange({ groupAggregate: null });
                  const [field, op] = next.split(':') as [string, AggregateOp];
                  onChange({ groupAggregate: { field, op } });
                }}
              />
            </FormField>
          </>
        ) : (
          <FormField label={t`Date field`}>
            <FieldChoice
              object={object}
              kind="calendar"
              value={view.dateField ?? ''}
              onChange={(dateField) => onChange({ dateField })}
            />
          </FormField>
        )}
      </PanelBody>
      {columns ? (
        <MenuList>
          <MenuLabel>
            <Trans>Columns</Trans>
          </MenuLabel>
          {columns.map((g) => {
            const shown = !view.hiddenGroups.includes(g.value);
            return (
              <MenuItem key={g.key} muted={!shown}>
                <Checkbox
                  checked={shown}
                  onChange={() =>
                    onChange({ hiddenGroups: toggleHidden(view.hiddenGroups, g.value) })
                  }
                  label={g.label}
                  truncate
                />
              </MenuItem>
            );
          })}
        </MenuList>
      ) : null}
    </Popover>
  );
}
