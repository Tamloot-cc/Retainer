import { Trans, useLingui } from '@lingui/react/macro';
import * as PopoverPrimitive from '@radix-ui/react-popover';
import { ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { type CSSProperties, type ReactNode, useState } from 'react';
import type { CategoryColor } from './colors.js';
import { cn } from './core.js';
import { useDragItem, useDropTarget } from './drag.js';
import { ColorDot } from './identity.js';
import { Button } from './index.js';
import { MonthPicker } from './month-picker.js';
import { PanelHeader, Popover } from './popover.js';

/** The bar over a month: its name, then previous, today and next. */
export function CalendarHeader({
  title,
  onPrevious,
  onNext,
  onToday,
  period = 'month',
  shortcuts,
  picker,
  children,
}: {
  title: string;
  /** Makes the title a button that opens a month to jump to a date from. */
  picker?: {
    value: string;
    today: string;
    shown: [string, string];
    onPick: (date: string) => void;
  };
  onPrevious: () => void;
  onNext: () => void;
  onToday: () => void;
  period?: 'day' | 'week' | 'month';
  shortcuts?: { previous: string; today: string; next: string };
  /** Notes at the end of the bar, e.g. records without a date. */
  children?: ReactNode;
}) {
  const { t } = useLingui();
  const previous = { day: t`Previous day`, week: t`Previous week`, month: t`Previous month` }[
    period
  ];
  const next = { day: t`Next day`, week: t`Next week`, month: t`Next month` }[period];
  return (
    <div className="@container/period shrink-0">
      {/* A short month and a long month need the same space for repeated Next clicks. */}
      <div className="grid min-h-11 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 border-b border-border px-3 py-1.5 md:px-5 @[38rem]/period:grid-cols-[12rem_auto_minmax(0,1fr)]">
        {/* With a picker, the title's button pads out; the heading's margin keeps the text aligned. */}
        <h2
          className={cn('min-w-0 truncate text-sm font-semibold', picker && '-ms-1.5')}
          aria-live="polite"
        >
          {picker ? <DatePickerTitle title={title} {...picker} /> : title}
        </h2>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            variant="ghost"
            size="iconSmall"
            aria-label={previous}
            shortcut={shortcuts?.previous}
            touch
            onClick={onPrevious}
          >
            <ChevronLeft size={16} className="rtl:rotate-180" />
          </Button>
          <Button variant="ghost" size="small" onClick={onToday} shortcut={shortcuts?.today} touch>
            <Trans>Today</Trans>
          </Button>
          <Button
            variant="ghost"
            size="iconSmall"
            aria-label={next}
            shortcut={shortcuts?.next}
            touch
            onClick={onNext}
          >
            <ChevronRight size={16} className="rtl:rotate-180" />
          </Button>
        </div>
        {children ? (
          <div className="col-span-2 flex min-w-0 flex-wrap items-center justify-end gap-2 text-xs text-muted-foreground empty:hidden @[38rem]/period:col-span-1">
            {children}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function DatePickerTitle({
  title,
  value,
  today,
  shown,
  onPick,
}: { title: string } & NonNullable<Parameters<typeof CalendarHeader>[0]['picker']>) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  return (
    <Popover
      label={t`Choose a date`}
      open={open}
      onOpenChange={setOpen}
      className="w-[min(92vw,17rem)]"
      trigger={
        <button
          type="button"
          aria-label={t`${title}, choose a date`}
          className="inline-flex max-w-full items-center gap-1 pointer-coarse:min-h-11 rounded-sm px-1.5 py-0.5 hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="truncate">{title}</span>
          <ChevronDown size={14} aria-hidden className="shrink-0 text-muted-foreground" />
        </button>
      }
    >
      <MonthPicker
        value={value}
        today={today}
        shown={shown}
        onPick={(date) => {
          setOpen(false);
          onPick(date);
        }}
      />
    </Popover>
  );
}

/**
 * A month as whole weeks under the names of the weekdays. Each day is a
 * heading with its records under it, so assistive technology moves day by
 * day by heading; the weekday row is for the eye only.
 */
export function MonthGrid({
  label,
  weekdays,
  minWeek,
  children,
}: {
  label: string;
  /** Short names, from the first day of the week. */
  weekdays: string[];
  /** A week's shortest height, when its days hold more rows than the default 7rem fits. */
  minWeek?: string;
  /** `CalendarDay`s, a week at a time. */
  children: ReactNode;
}) {
  return (
    <section aria-label={label} className="flex min-h-0 flex-1 flex-col overflow-auto">
      <div
        aria-hidden
        className="sticky top-0 z-10 grid shrink-0 grid-cols-7 border-b border-border bg-sidebar"
      >
        {weekdays.map((d) => (
          <div key={d} className="truncate px-2 py-1.5 text-xs font-medium text-muted-foreground">
            {d}
          </div>
        ))}
      </div>
      <div
        className="grid min-h-0 flex-1 auto-rows-[minmax(var(--week),1fr)] grid-cols-7"
        style={{ '--week': minWeek ?? '7rem' } as CSSProperties}
      >
        {children}
      </div>
    </section>
  );
}

/**
 * One day: its number (marked when it is today), its records and a "more"
 * control. Days outside the month are dimmed. A drop target unless `locked`.
 */
export function CalendarDay({
  id,
  label,
  day,
  outside = false,
  today = false,
  locked = false,
  openDay,
  children,
  more,
}: {
  id: string;
  /** The full date, read by assistive technology. */
  label: string;
  day: number;
  outside?: boolean;
  today?: boolean;
  locked?: boolean;
  /** Makes the day number a button that opens the day (the Calendar page's Day view). */
  openDay?: () => void;
  children?: ReactNode;
  more?: ReactNode;
}) {
  const { t } = useLingui();
  const drop = useDropTarget(id, locked);
  const number = cn(
    'mb-0.5 flex h-6 min-w-6 shrink-0 items-center justify-center self-end rounded-full px-1 text-xs tabular-nums',
    today
      ? 'bg-accent font-semibold text-accent-foreground'
      : outside
        ? 'text-muted-foreground/60'
        : 'text-muted-foreground',
  );
  return (
    <div
      ref={drop.ref}
      data-outside={outside || undefined}
      data-over={drop.isOver || undefined}
      className="flex min-w-0 flex-col gap-0.5 overflow-hidden border-b border-e border-border p-1 transition-colors nth-[7n]:border-e-0 data-outside:bg-muted/40 data-over:bg-accent/8"
    >
      <h3 className="sr-only" aria-current={today ? 'date' : undefined}>
        {today ? t`${label}, today` : label}
      </h3>
      {openDay ? (
        <button
          type="button"
          aria-label={t`Open ${label}`}
          onClick={openDay}
          className={cn(
            number,
            !today && 'hover:bg-hover hover:text-foreground',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          )}
        >
          {day}
        </button>
      ) : (
        <span aria-hidden className={number}>
          {day}
        </span>
      )}
      {children}
      {more}
    </div>
  );
}

const ENTRY =
  'flex h-6 min-w-0 shrink-0 items-center gap-1.5 rounded-sm border border-border bg-card px-1.5 text-start text-xs';

function EntryBody({
  title,
  time,
  category,
}: {
  title: string;
  time?: string;
  category?: { color: CategoryColor; label: string };
}) {
  return (
    <>
      {category ? <ColorDot color={category.color} label={category.label} /> : null}
      {time ? <span className="shrink-0 tabular-nums text-muted-foreground">{time}</span> : null}
      <span className="min-w-0 truncate font-medium">{title}</span>
    </>
  );
}

/** The same identity is announced on focus and during keyboard moves. */
export function calendarEntryLabel(title: string, time?: string, category?: string) {
  return [title, time, category].filter(Boolean).join(', ');
}

/**
 * A record on a day. Click or Enter opens it; with `draggable`, Space picks
 * it up to move to another day.
 */
export function CalendarEntry({
  id,
  day,
  item,
  title,
  time,
  category,
  draggable,
  selected = false,
  pending = false,
  inPanel = false,
  recordId,
  onOpen,
}: {
  /** Unique among everything draggable on the calendar. */
  id: string;
  /** The record's ID; `id` differs from it in a day's "more" panel. */
  recordId: string;
  day: string;
  /** What `DragArea` hands back when this is moved. */
  item: unknown;
  title: string;
  time?: string;
  category?: { color: CategoryColor; label: string };
  draggable: boolean;
  selected?: boolean;
  pending?: boolean;
  /** In a day's "more" panel: opening the record closes the panel. */
  inPanel?: boolean;
  onOpen: () => void;
}) {
  const drag = useDragItem(id, day, item, !draggable);
  // A native button: Enter clicks it (opening the record). While it is being
  // dragged from the keyboard, the drag consumes Space and Enter instead.
  const entry = (
    <button
      ref={drag.ref}
      type="button"
      {...drag.handle}
      aria-label={calendarEntryLabel(title, time, category?.label)}
      aria-current={selected || undefined}
      data-record-sheet-trigger={inPanel ? undefined : recordId}
      data-row={recordId}
      data-pending={pending || undefined}
      data-dragging={drag.isDragging || undefined}
      onClick={onOpen}
      className={cn(
        ENTRY,
        'w-full transition-[border-color,opacity] hover:border-muted-foreground/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-[current]:bg-selection aria-[current]:border-accent aria-[current]:ring-1 aria-[current]:ring-accent data-dragging:opacity-40 data-pending:opacity-60',
        draggable && 'touch-manipulation',
      )}
    >
      <EntryBody title={title} time={time} category={category} />
    </button>
  );
  return inPanel ? <PopoverPrimitive.Close asChild>{entry}</PopoverPrimitive.Close> : entry;
}

/** The entry under the pointer while it is dragged. */
export function EntryPreview({
  title,
  time,
  category,
}: {
  title: string;
  time?: string;
  category?: { color: CategoryColor; label: string };
}) {
  return (
    <div className={cn(ENTRY, 'w-40 cursor-grabbing shadow-lg ring-1 ring-accent/40')}>
      <EntryBody title={title} time={time} category={category} />
    </div>
  );
}

/** "3 more": the rest of a busy day's records in a panel. */
export function MoreEntries({
  title,
  hiddenRecordIds,
  count = hiddenRecordIds.length,
  text = `${count} more`,
  label,
  className,
  children,
}: {
  /** The day, as the panel's heading. */
  title: string;
  hiddenRecordIds: string[];
  count?: number;
  /** What the button shows; "N more" by default. */
  text?: string;
  /** The button's accessible name, when its text alone doesn't say enough. */
  label?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Popover
      label={title}
      trigger={
        <button
          type="button"
          aria-label={label}
          data-record-sheet-trigger={hiddenRecordIds.join(' ')}
          className={cn(
            'h-5 shrink-0 truncate rounded-sm px-1.5 text-start text-xs whitespace-nowrap text-muted-foreground hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            className,
          )}
        >
          {text}
        </button>
      }
    >
      <PanelHeader title={title} />
      <div className="flex flex-col gap-1 overflow-y-auto p-2">{children}</div>
    </Popover>
  );
}
