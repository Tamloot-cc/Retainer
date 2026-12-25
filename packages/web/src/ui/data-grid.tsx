import { useLingui } from '@lingui/react/macro';
import * as PopoverPrimitive from '@radix-ui/react-popover';
import { ArrowDown, ArrowUp, Pencil, X } from 'lucide-react';
import {
  memo,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  type Ref,
  type UIEventHandler,
  useRef,
  useState,
} from 'react';
import { useDisplay } from '../locales/format.js';
import { Checkbox } from './choice.js';
import { cn, isPlainClick, keepMovedFocus, PLACEMENT, ROW_STATE } from './core.js';
import { composing } from './keyboard.js';
import { ApiName, CopyButton } from './layout.js';
import { type EditorHandlers, EditorHostContext, isViewControl } from './property.js';
import { ActionTooltip, DescriptionTooltip } from './tooltip.js';

type GridColumn = {
  id: string;
  label: string;
  description?: string | null;
  /** Developer view: the API name, shown after the label. */
  apiName?: string;
  width: number;
  sortable?: boolean;
  /** Pinned to the left edge; can't be dragged or dropped on. */
  pinned?: boolean;
};
/** `label` names the row for its checkbox: "Select Acme". */
type GridRow = { id: string; label?: string; cells: ReactNode[] };
/** Row checkboxes: which rows are selected, and how to change that. */
export type GridSelection = {
  selected: ReadonlySet<string>;
  onToggle: (row: string) => void;
  /** Selects every row shown, or clears the selection when all are selected. */
  onToggleAll: () => void;
};

/** The checkbox column's width; the pinned label column sits right after it. */
const CHECK_WIDTH = 40;

export const MIN_COLUMN_WIDTH = 80;
export const MAX_COLUMN_WIDTH = 640;
const STEP = 16;
export const clampWidth = (w: number) =>
  Math.round(Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, w)));

/**
 * A spreadsheet-style record grid: sticky header and first column, click a
 * header to sort, drag a header edge to resize, drag a header to reorder.
 * The grid owns no data; changes come back through the callbacks.
 */
export function DataGrid({
  label,
  ref,
  onScroll,
  columns,
  rows,
  sort,
  onSort,
  onResize,
  onReorder,
  onOpenRow,
  selectedRow,
  selection,
  lines = 1,
  keyboardRows = false,
}: {
  label: string;
  ref?: Ref<HTMLElement>;
  onScroll?: UIEventHandler<HTMLElement>;
  /** Lines of text a row has room for; cell renderers decide which values wrap. */
  lines?: 1 | 2 | 3;
  keyboardRows?: boolean;
  columns: GridColumn[];
  rows: GridRow[];
  selection?: GridSelection;
  /** The row whose record is open beside the grid; it stays highlighted. */
  selectedRow?: string;
  sort?: { column: string; direction: 'asc' | 'desc' };
  onSort?: (column: string) => void;
  onResize?: (column: string, width: number) => void;
  onReorder?: (column: string, target: string) => void;
  onOpenRow?: (row: string) => void;
}) {
  const { t } = useLingui();
  const display = useDisplay();
  const [draft, setDraft] = useState<{ id: string; width: number } | null>(null),
    [dragging, setDragging] = useState<string | null>(null),
    [over, setOver] = useState<string | null>(null);
  const resizing = useRef(false);
  const widthOf = (c: GridColumn) => (draft?.id === c.id ? draft.width : c.width);
  const pinLeft = selection ? CHECK_WIDTH : 0;
  const pinned = columns.find((c) => c.pinned);
  // Leave room to read scrolling cells without changing the saved column width.
  const pinnedWidth = pinned
    ? `min(${widthOf(pinned)}px, max(${MIN_COLUMN_WIDTH}px, 100cqi - ${pinLeft}px - 8rem))`
    : '0px';
  const unpinnedWidth = columns.reduce((sum, c) => sum + (c.pinned ? 0 : widthOf(c)), pinLeft);
  const all = rows.length > 0 && rows.every((r) => selection?.selected.has(r.id));
  const some = !all && rows.some((r) => selection?.selected.has(r.id));

  function startResize(e: ReactPointerEvent<HTMLDivElement>, column: GridColumn) {
    e.preventDefault();
    e.stopPropagation();
    resizing.current = true;
    const startX = e.clientX,
      startWidth = column.width;
    const direction = getComputedStyle(e.currentTarget).direction === 'rtl' ? -1 : 1;
    let latest = startWidth;
    const move = (ev: PointerEvent) => {
      latest = clampWidth(startWidth + (ev.clientX - startX) * direction);
      setDraft({ id: column.id, width: latest });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.style.removeProperty('cursor');
      resizing.current = false;
      setDraft(null);
      if (latest !== startWidth) onResize?.(column.id, latest);
    };
    document.body.style.cursor = 'col-resize';
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }
  // Arrow keys resize a step per press, and save once the key is let go,
  // as a pointer does: holding a key repeats without a save per step.
  function keyResize(e: ReactKeyboardEvent, column: GridColumn) {
    const by = e.key === 'ArrowLeft' ? -STEP : e.key === 'ArrowRight' ? STEP : 0;
    if (!by) return;
    e.preventDefault();
    setDraft({
      id: column.id,
      width: clampWidth(
        widthOf(column) + by * (getComputedStyle(e.currentTarget).direction === 'rtl' ? -1 : 1),
      ),
    });
  }
  function endKeyResize(column: GridColumn) {
    if (resizing.current || draft?.id !== column.id) return;
    setDraft(null);
    if (draft.width !== column.width) onResize?.(column.id, draft.width);
  }
  return (
    <section
      ref={ref}
      onScroll={onScroll}
      aria-label={label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: lets keyboard users scroll a wide grid.
      tabIndex={0}
      className="@container min-h-0 min-w-0 flex-1 overflow-auto scroll-pt-10 pointer-coarse:scroll-pt-12 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <table
        className="border-separate border-spacing-0 text-sm"
        style={{ tableLayout: 'fixed', width: `max(100%, ${unpinnedWidth}px + ${pinnedWidth})` }}
      >
        <colgroup>
          {selection ? <col style={{ width: CHECK_WIDTH }} /> : null}
          {columns.map((c) => (
            <col key={c.id} style={{ width: c.pinned ? pinnedWidth : widthOf(c) }} />
          ))}
          <col />
        </colgroup>
        <thead>
          <tr>
            {selection ? (
              <th
                scope="col"
                className="sticky start-0 top-0 z-20 h-9 border-b border-border bg-sidebar p-0"
              >
                <div className="flex h-9 items-center justify-center pointer-coarse:h-11">
                  <Checkbox
                    aria-label={t`Select all rows on this page`}
                    checked={all}
                    ref={(el) => {
                      if (el) el.indeterminate = some;
                    }}
                    onChange={selection.onToggleAll}
                  />
                </div>
              </th>
            ) : null}
            {columns.map((c) => {
              const sorted = sort?.column === c.id ? sort.direction : undefined;
              const canDrag = !!onReorder && !c.pinned;
              return (
                <th
                  key={c.id}
                  scope="col"
                  aria-sort={
                    sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : undefined
                  }
                  draggable={canDrag}
                  style={c.pinned ? { insetInlineStart: pinLeft } : undefined}
                  onDragStart={(e) => {
                    if (resizing.current) return e.preventDefault();
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', c.id);
                    setDragging(c.id);
                  }}
                  onDragEnd={() => {
                    setDragging(null);
                    setOver(null);
                  }}
                  onDragOver={(e) => {
                    if (!dragging || c.pinned || dragging === c.id) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    setOver(c.id);
                  }}
                  onDragLeave={() => setOver((o) => (o === c.id ? null : o))}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (dragging && dragging !== c.id) onReorder?.(dragging, c.id);
                    setDragging(null);
                    setOver(null);
                  }}
                  className={cn(
                    'group/th sticky top-0 z-10 h-9 border-b border-border border-e border-e-border/40 bg-sidebar p-0 text-start text-xs font-medium text-muted-foreground',
                    c.pinned && 'z-20',
                    canDrag && 'cursor-grab active:cursor-grabbing',
                    dragging === c.id && 'opacity-50',
                    over === c.id && 'shadow-[inset_2px_0_0_var(--accent)]',
                  )}
                >
                  <div className="relative flex h-9 items-center pointer-coarse:h-11">
                    <DescriptionTooltip description={c.description}>
                      {c.sortable && onSort ? (
                        <button
                          type="button"
                          onClick={() => onSort(c.id)}
                          title={c.description?.trim() ? undefined : t`Sort by ${display(c.label)}`}
                          className="flex h-full min-w-0 flex-1 items-center gap-1.5 px-3 text-start hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        >
                          <span className="truncate">
                            {c.label}
                            {c.apiName ? <ApiName>{c.apiName}</ApiName> : null}
                          </span>
                          {sorted === 'asc' ? (
                            <ArrowUp size={12} className="shrink-0 text-foreground" />
                          ) : sorted === 'desc' ? (
                            <ArrowDown size={12} className="shrink-0 text-foreground" />
                          ) : (
                            <ArrowUp
                              size={12}
                              aria-hidden
                              className="shrink-0 opacity-0 transition-opacity group-hover/th:opacity-40"
                            />
                          )}
                        </button>
                      ) : (
                        <span
                          className="truncate px-3"
                          tabIndex={c.description?.trim() ? 0 : undefined}
                        >
                          {c.label}
                          {c.apiName ? <ApiName>{c.apiName}</ApiName> : null}
                        </span>
                      )}
                    </DescriptionTooltip>
                    {onResize ? (
                      // biome-ignore lint/a11y/useSemanticElements: a focusable splitter has no native element.
                      <div
                        role="separator"
                        aria-orientation="vertical"
                        aria-label={t`Resize ${display(c.label)}`}
                        aria-valuenow={widthOf(c)}
                        aria-valuemin={MIN_COLUMN_WIDTH}
                        aria-valuemax={MAX_COLUMN_WIDTH}
                        tabIndex={0}
                        draggable={false}
                        onPointerDown={(e) => startResize(e, c)}
                        onKeyDown={(e) => keyResize(e, c)}
                        onKeyUp={() => endKeyResize(c)}
                        onBlur={() => endKeyResize(c)}
                        onDragStart={(e) => e.preventDefault()}
                        className={cn(
                          'absolute -end-px top-0 z-10 h-full w-1.5 cursor-col-resize touch-none hover:bg-accent focus-visible:bg-accent focus-visible:outline-none',
                          draft?.id === c.id && 'bg-accent',
                        )}
                      />
                    ) : null}
                  </div>
                </th>
              );
            })}
            <th aria-hidden className="sticky top-0 z-10 border-b border-border bg-sidebar" />
          </tr>
        </thead>
        <GridBody
          rows={rows}
          columns={columns}
          onOpenRow={onOpenRow}
          selectedRow={selectedRow}
          selection={selection}
          pinLeft={pinLeft}
          lines={lines}
          keyboardRows={keyboardRows}
        />
      </table>
    </section>
  );
}

const ROW_BG = `bg-background ${ROW_STATE}`;
/** Room for one, two or three lines of text in a row. */
const ROW_HEIGHT = { 1: 'h-9 pointer-coarse:h-11', 2: 'h-14', 3: 'h-19' } as const;
const CELL = `border-b border-border border-e border-e-border/40 p-0 ${ROW_BG}`;
const PINNED_CELL = `${CELL} sticky z-[5]`;

/** Rows re-render only when their data changes, not while a column is resized or dragged. */
const GridBody = memo(function GridBody({
  rows,
  columns,
  onOpenRow,
  selectedRow,
  selection,
  pinLeft,
  lines,
  keyboardRows,
}: {
  rows: GridRow[];
  columns: GridColumn[];
  onOpenRow?: (row: string) => void;
  selectedRow?: string;
  selection?: GridSelection;
  pinLeft: number;
  lines: 1 | 2 | 3;
  keyboardRows: boolean;
}) {
  const { t } = useLingui();
  const display = useDisplay();
  function openRow(e: ReactMouseEvent, id: string) {
    if (onOpenRow && isPlainClick(e)) onOpenRow(id);
  }
  return (
    <tbody>
      {rows.map((r) => (
        <tr
          key={r.id}
          data-row={r.id}
          data-record-sheet-trigger={keyboardRows && r.cells.length === 0 ? r.id : undefined}
          tabIndex={keyboardRows ? -1 : undefined}
          onClick={(e) => openRow(e, r.id)}
          data-selected={r.id === selectedRow || selection?.selected.has(r.id) || undefined}
          className={cn(
            'group focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
            onOpenRow && 'cursor-pointer',
          )}
        >
          {selection ? (
            <td className={`${CELL} sticky start-0 z-[5]`}>
              <div className="flex h-9 items-center justify-center pointer-coarse:h-11">
                <Checkbox
                  aria-label={r.label ? t`Select ${display(r.label)}` : t`Select row`}
                  checked={selection.selected.has(r.id)}
                  onChange={() => selection.onToggle(r.id)}
                />
              </div>
            </td>
          ) : null}
          {r.cells.map((cell, i) => {
            const column = columns[i];
            const Cell = column?.pinned ? 'th' : 'td';
            return (
              <Cell
                key={column?.id ?? i}
                scope={column?.pinned ? 'row' : undefined}
                data-column={column?.id}
                className={column?.pinned ? `${PINNED_CELL} text-start font-normal` : CELL}
                style={column?.pinned ? { insetInlineStart: pinLeft } : undefined}
              >
                <div
                  className={cn(
                    'flex items-center gap-1 overflow-hidden whitespace-nowrap px-3 [&>*]:min-w-0 [&>*]:truncate',
                    ROW_HEIGHT[lines],
                    i === 0 ? 'text-foreground' : 'text-secondary-foreground',
                  )}
                >
                  {cell}
                </div>
              </Cell>
            );
          })}
          <td aria-hidden className={`border-b border-border ${ROW_BG}`} />
        </tr>
      ))}
    </tbody>
  );
});

/**
 * A grid cell a person can edit: its value, and a pencil that shows on hover
 * or focus and opens `editor` in a layer anchored to the cell.
 */
export function EditableCell({
  label,
  editor,
  copyValue,
  wide = false,
  children,
}: {
  label: string;
  /** The editor, rendered only while open; `close` dismisses it. */
  editor: (close: () => void) => ReactNode;
  copyValue?: string;
  /** Room for a form of several controls, rather than a list to pick from. */
  wide?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  // The editor inside decides what a click outside (save) and Escape (drop
  // the draft) mean, and closes itself when it's done.
  const { t } = useLingui();
  const display = useDisplay();
  const handlers = useRef<EditorHandlers | null>(null);
  const pencil = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLDivElement>(null);
  return (
    <PopoverPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && handlers.current) handlers.current.outside();
        else setOpen(next);
      }}
    >
      <PopoverPrimitive.Anchor asChild>
        <div className="group/cell relative flex min-w-0 flex-1 items-center self-stretch">
          {/* The pencil is the keyboard path for the cell's pointer shortcut. */}
          {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: the adjacent button opens the same editor. */}
          <span
            className="flex min-w-0 flex-1 cursor-pointer items-center self-stretch [&>*]:min-w-0"
            onClick={(e) => {
              if (!isPlainClick(e)) return;
              e.stopPropagation();
              setOpen(true);
            }}
          >
            {children}
          </span>
          {copyValue ? <CellCopyButton label={label} value={copyValue} besideAction /> : null}
          <ActionTooltip label={t`Edit ${display(label)}`}>
            <PopoverPrimitive.Trigger asChild ref={pencil}>
              <button
                type="button"
                aria-label={t`Edit ${display(label)}`}
                className={cn(
                  CELL_ACTION,
                  'flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-fine:end-0 data-[state=open]:opacity-100',
                )}
              >
                <Pencil size={12} />
              </button>
            </PopoverPrimitive.Trigger>
          </ActionTooltip>
        </div>
      </PopoverPrimitive.Anchor>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          ref={content}
          align="start"
          {...PLACEMENT}
          // The editor takes focus itself.
          onOpenAutoFocus={(e) => e.preventDefault()}
          // A save can finish after the person moved on. Handing focus back to
          // the pencil then would close the menu they just opened.
          onCloseAutoFocus={(e) => keepMovedFocus(e, pencil.current)}
          onInteractOutside={(event) => {
            const original = event.detail.originalEvent;
            // Focus may travel through a menu or a portal after leaving the
            // editor to change View. Only a focus departure from the editor
            // itself or a deliberate outside click can finish this edit.
            if (
              isViewControl(original.target) ||
              (original instanceof FocusEvent &&
                !(
                  original.relatedTarget instanceof Node &&
                  content.current?.contains(original.relatedTarget)
                ))
            )
              event.preventDefault();
          }}
          onEscapeKeyDown={(e) => {
            if (!handlers.current) return;
            e.preventDefault();
            if (!composing(e) && !e.repeat) handlers.current.cancel();
          }}
          className={cn('z-50', wide ? 'w-[min(92vw,22rem)]' : 'w-[min(92vw,16rem)]')}
        >
          <EditorHostContext.Provider value={handlers}>
            {editor(() => setOpen(false))}
          </EditorHostContext.Provider>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

// Hover controls float over the edge of the cell, leaving the value its full
// width until needed. On touch they sit alongside the value.
const CELL_ACTION = `pointer-fine:absolute pointer-fine:top-1/2 pointer-fine:-translate-y-1/2 pointer-fine:bg-background ${ROW_STATE} pointer-fine:opacity-0 pointer-fine:pointer-events-none group-hover/cell:opacity-100 group-hover/cell:pointer-events-auto group-focus-within/cell:opacity-100 group-focus-within/cell:pointer-events-auto`;

function CellCopyButton({
  label,
  value,
  besideAction = false,
}: {
  label: string;
  value: string;
  besideAction?: boolean;
}) {
  const { t } = useLingui();
  const display = useDisplay();
  return (
    <CopyButton
      label={t`Copy ${display(label)}`}
      value={value}
      iconOnly
      className={cn(CELL_ACTION, besideAction ? 'pointer-fine:end-6' : 'pointer-fine:end-0')}
    />
  );
}

/** A cell with a copy action and no inline editor. */
export function CopyableCell({
  label,
  value,
  besideAction,
  children,
}: {
  label: string;
  value: string;
  besideAction?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="group/cell relative flex min-w-0 flex-1 items-center self-stretch">
      <span className="min-w-0 flex-1 truncate">{children}</span>
      <CellCopyButton label={label} value={value} besideAction={besideAction} />
    </div>
  );
}

export function FilterChip({
  field,
  operator,
  value,
  onRemove,
}: {
  field: string;
  operator?: string;
  value?: string;
  onRemove: () => void;
}) {
  const { t } = useLingui();
  const display = useDisplay();
  const removeLabel = t`Remove filter ${display(field)}`;
  return (
    <span className="inline-flex h-7 max-w-full items-center gap-1 rounded-md border border-border bg-muted/50 ps-2 text-xs">
      <span className="shrink-0 font-medium">{field}</span>
      {operator ? <span className="shrink-0 text-muted-foreground">{operator}</span> : null}
      {value ? (
        <span className="truncate font-medium" title={value}>
          {value}
        </span>
      ) : null}
      <ActionTooltip label={removeLabel}>
        <button
          type="button"
          onClick={onRemove}
          aria-label={removeLabel}
          className="flex h-full shrink-0 items-center rounded-e-md px-1.5 text-muted-foreground hover:bg-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          <X size={12} />
        </button>
      </ActionTooltip>
    </span>
  );
}

/** The bar under a grid: what's shown on the left, paging on the right. */
export function GridFooter({ children, end }: { children: ReactNode; end?: ReactNode }) {
  return (
    <footer className="flex h-10 shrink-0 items-center gap-3 border-t border-border bg-sidebar px-3 text-xs text-muted-foreground pointer-coarse:min-h-12 md:h-[calc(var(--workspace-footer-height)-var(--workspace-bottom-inset))] md:px-5">
      <div className="min-w-0 flex-1 truncate tabular-nums">{children}</div>
      {end ? <div className="flex shrink-0 items-center gap-1">{end}</div> : null}
    </footer>
  );
}
