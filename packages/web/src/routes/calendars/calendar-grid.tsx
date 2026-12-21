import { Trans, useLingui } from '@lingui/react/macro';
import { Close as PopoverClose } from '@radix-ui/react-popover';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import {
  type CSSProperties,
  type ReactElement,
  type RefObject,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { MoreEntries } from '../../ui/calendar.js';
import { cn } from '../../ui/core.js';
import { type DayRowLayout, layoutDayRow } from './all-day.js';
import { blockLayout } from './block-layout.js';
import {
  busyTitle,
  type CalendarDayData,
  dateLabel,
  dayItemLabel,
  isDayItem,
  type Meeting,
  MINUTE,
  meetingStart,
  meetingTime,
  meetingTimeLabel,
  meetingTitle,
  type Slot,
  timedBlocks,
} from './calendar-model.js';
import { FreeTimeSelect } from './free-time-select.js';
import { MeetingPeek } from './meeting-card.js';
import { layoutColumns, type TimedSegment } from './overlap.js';

const rem = (minutes: number) => `${minutes / 20}rem`;
const regularDay = 24 * 60;
/** The all-day row shows this many lanes until "+N more" is clicked. */
const ALL_DAY_LANES = 2;
/** The shortest a timed card is drawn, in minutes, so its title fits. */
const MIN_CARD_MINUTES = 28;
/** Week view fits as many overlap columns as keep each at least this wide, 2 to 3. */
const MIN_COLUMN_PX = 75;
const WEEK_COLUMNS = { min: 2, max: 3 };
/** Day view fits this many overlap columns. */
const DAY_COLUMNS = 4;
const hourLines = `repeating-linear-gradient(
  to bottom,
  transparent 0 calc(1.5rem - 1px),
  color-mix(in srgb, var(--border) 50%, transparent) calc(1.5rem - 1px) 1.5rem,
  transparent 1.5rem calc(3rem - 1px),
  var(--border) calc(3rem - 1px) 3rem
)`;
const hourLabels = Array.from({ length: 24 }, (_, hour) => ({
  hour,
  label: new Date(hour * 3_600_000).toLocaleTimeString(undefined, {
    hour: 'numeric',
    timeZone: 'UTC',
  }),
}));

/** An element's rendered size, measured before paint and kept current. */
function useSize(ref: RefObject<HTMLElement | null>) {
  const [size, setSize] = useState<{ width: number; height: number }>();
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => {
      const { width, height } = element.getBoundingClientRect();
      setSize((previous) =>
        previous?.width === width && previous.height === height ? previous : { width, height },
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return size;
}

/** The arrows on a bar that runs past the visible dates. */
function Continues({ side }: { side: 'before' | 'after' }) {
  const Icon = side === 'before' ? ChevronLeft : ChevronRight;
  return <Icon aria-hidden size={12} className="-mx-0.5 shrink-0 rtl:rotate-180" />;
}

const FOCUS = 'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring';

/**
 * A meeting or Busy block. `block` is a timed card in the Week or Day grid; it
 * shows as much as its rendered `size` (in pixels) allows. `bar` is an all-day or long item
 * in the all-day row or a Month week. `row` is a timed meeting in Month: a dot,
 * its start and its title. `panel` lists it in a "more" panel.
 */
export function MeetingCard({
  item,
  zone,
  open,
  variant,
  continues,
  size,
}: {
  item: Meeting;
  zone: string;
  open: (id: string) => void;
  variant: 'block' | 'bar' | 'row' | 'panel';
  continues?: { before: boolean; after: boolean };
  size?: { width: number; height: number };
}) {
  const { t, i18n } = useLingui();
  const time = meetingTimeLabel(item, zone, i18n);
  const day = isDayItem(item);
  const start = day ? null : meetingStart(item.from, zone);
  const title = day && !continues?.before ? dayItemLabel(item, zone) : item.label;
  const id = item.id;
  if (!id) {
    // Busy: neutral everywhere, no hue and no button.
    return (
      <div
        className={cn(
          'calendar-busy flex min-w-0 items-center gap-1 overflow-hidden rounded px-1.5 text-xs leading-5 text-muted-foreground',
          variant === 'bar' && continues?.before && 'rounded-s-none',
          variant === 'bar' && continues?.after && 'rounded-e-none',
        )}
        title={t`From ${item.calendars.map(({ name }) => name).join(', ')}. Only the time is shared.`}
      >
        {continues?.before ? <Continues side="before" /> : null}
        <span aria-hidden className="min-w-0 flex-1 truncate">
          <Trans>Busy</Trans>
          {start && variant !== 'bar' ? ` ${start}` : ''}
        </span>
        {continues?.after ? <Continues side="after" /> : null}
        <span className="sr-only">{busyTitle(item, time, i18n)}</span>
      </div>
    );
  }
  const label = meetingTitle(item, time, i18n);
  const common = {
    type: 'button' as const,
    'data-record-sheet-trigger': id,
    'aria-label': label,
    title: label,
    // In a "more" panel a click opens the record; elsewhere it opens the meeting's card.
    ...(variant === 'panel' ? { onClick: () => open(id) } : {}),
    'data-color': item.color,
    'data-response': item.response,
  };
  let button: ReactElement<{ onClick?: () => void }>;
  if (variant === 'row') {
    button = (
      <button
        {...common}
        className={cn(
          'calendar-row flex h-5 w-full min-w-0 shrink-0 items-center gap-1.5 rounded px-1 text-start text-xs hover:bg-hover',
          FOCUS,
        )}
      >
        <span aria-hidden className="category-dot size-2 shrink-0 rounded-full" />
        <time dateTime={item.from} className="shrink-0 text-muted-foreground tabular-nums">
          {start}
        </time>
        <span className="calendar-row-title min-w-0 truncate font-medium">{item.label}</span>
      </button>
    );
  } else if (variant === 'block') {
    const layout = size ? blockLayout(size.height, size.width) : undefined;
    const lines = layout?.size === 'lg' ? layout.titleLines : 1;
    button = (
      <button
        {...common}
        data-size={layout?.size}
        className={cn(
          'calendar-item flex size-full min-w-0 overflow-hidden rounded px-1.5 text-start text-xs leading-4',
          FOCUS,
          layout?.size === 'lg' ? 'flex-col py-0.5' : 'items-start gap-1.5',
          layout?.size === 'sm' && 'py-0.5',
        )}
      >
        <span
          className={cn('min-w-0 font-semibold', lines === 1 ? 'truncate' : 'line-clamp-(--lines)')}
          style={lines === 1 ? undefined : ({ '--lines': lines } as CSSProperties)}
        >
          {item.label}
        </span>
        {layout?.showTime ? (
          <time dateTime={item.from} className="min-w-0 shrink-0 truncate font-normal tabular-nums">
            {layout.size === 'sm' ? start : meetingTime(item.from, item.to, zone, i18n)}
          </time>
        ) : null}
      </button>
    );
  } else {
    button = (
      <button
        {...common}
        className={cn(
          'calendar-item flex w-full min-w-0 items-center gap-1 overflow-hidden rounded px-1.5 text-start text-xs leading-5',
          FOCUS,
          continues?.before && 'rounded-s-none',
          continues?.after && 'rounded-e-none',
        )}
      >
        {continues?.before ? <Continues side="before" /> : null}
        <span className="min-w-0 flex-1 truncate font-semibold">{title}</span>
        {variant === 'panel' && !day ? (
          <time dateTime={item.from} className="shrink-0 font-normal tabular-nums">
            {start}
          </time>
        ) : null}
        {continues?.after ? <Continues side="after" /> : null}
      </button>
    );
  }
  if (variant === 'panel') return <PopoverClose asChild>{button}</PopoverClose>;
  return (
    <MeetingPeek item={{ ...item, id }} zone={zone} open={open}>
      {button}
    </MeetingPeek>
  );
}

/** The items of a "more" panel: what it hides, listed whole. */
export function PanelList({
  items,
  zone,
  open,
}: {
  items: Meeting[];
  zone: string;
  open: (id: string) => void;
}) {
  return items.map((item) => (
    <MeetingCard key={item.key} item={item} zone={zone} open={open} variant="panel" />
  ));
}

/** A Busy block: a neutral band across the column, behind the meetings. */
function BusyBand({
  item,
  top,
  bottom,
  zone,
  labelled,
}: {
  item: Meeting;
  top: number;
  bottom: number;
  zone: string;
  labelled: boolean;
}) {
  const { i18n } = useLingui();
  return (
    <div
      className="calendar-busy pointer-events-none absolute inset-x-0 overflow-hidden px-1.5 text-[11px] leading-5 text-muted-foreground"
      style={{ top: rem(top), height: rem(bottom - top) }}
    >
      {labelled ? (
        <span aria-hidden>
          <Trans>Busy</Trans>
        </span>
      ) : null}
      <span className="sr-only">
        {busyTitle(item, meetingTime(item.from, item.to, zone, i18n), i18n)}
      </span>
    </div>
  );
}

function TimedDay({
  day,
  zone,
  now,
  today,
  maxColumns,
  open,
  schedule,
}: {
  day: CalendarDayData;
  zone: string;
  now: Date;
  today: string;
  /** Day view: a number. Week view: undefined, from the column's width. */
  maxColumns?: number;
  open: (id: string) => void;
  schedule?: (slot: Slot) => void;
}) {
  const { t, i18n } = useLingui();
  const { start, end, items, date } = day;
  const total = (end - start) / MINUTE;
  const transition = total !== regularDay;
  const column = useRef<HTMLElement>(null);
  const measured = useSize(column);
  const width = measured?.width;
  const max =
    maxColumns ??
    (width
      ? Math.min(WEEK_COLUMNS.max, Math.max(WEEK_COLUMNS.min, Math.floor(width / MIN_COLUMN_PX)))
      : WEEK_COLUMNS.max);
  const { busy, layout, segments } = useMemo(() => {
    const blocks = timedBlocks(items, start, end);
    const segments: TimedSegment[] = blocks
      .filter(({ item }) => item.id)
      .map((block) => {
        const top = Math.min(block.top, Math.max(0, total - MIN_CARD_MINUTES));
        const bottom = Math.min(total, Math.max(block.bottom, top + MIN_CARD_MINUTES));
        return { ...block, top, bottom };
      });
    return {
      busy: blocks.filter(({ item }) => !item.id),
      segments,
      layout: layoutColumns(segments, max),
    };
  }, [items, start, end, total, max]);
  const currentMinute = (+now - start) / MINUTE;
  return (
    <section
      ref={column}
      aria-label={dateLabel(date, { dateStyle: 'full' }, i18n)}
      className="relative min-w-0 self-start border-e border-border last:border-e-0"
      style={{ height: rem(total), backgroundImage: hourLines }}
    >
      {transition ? (
        <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
          {Array.from(
            { length: Math.ceil(total / 60) },
            (_, hour) => start + hour * 60 * MINUTE,
          ).map((instant) => (
            <div key={instant} className="h-12 px-1 text-[10px] text-muted-foreground">
              {new Date(instant).toLocaleTimeString(undefined, {
                hour: 'numeric',
                minute: '2-digit',
                timeZone: zone,
                timeZoneName: 'short',
              })}
            </div>
          ))}
        </div>
      ) : null}
      {busy.map(({ item, top, bottom }) => (
        <BusyBand
          key={item.key}
          item={item}
          top={top}
          bottom={bottom}
          zone={zone}
          labelled={!segments.some((meeting) => meeting.top < top + 30 && meeting.bottom > top)}
        />
      ))}
      {schedule && total > 0 ? (
        <FreeTimeSelect date={date} start={start} total={total} zone={zone} schedule={schedule} />
      ) : null}
      {layout.blocks.map(({ item, top, bottom, column, span, columns }) => (
        <div
          key={item.key}
          className="absolute z-10 px-px pb-px"
          style={{
            top: rem(top),
            height: rem(bottom - top),
            insetInlineStart: `${(column * 100) / columns}%`,
            inlineSize: `${(span * 100) / columns}%`,
          }}
        >
          <MeetingCard
            item={item}
            zone={zone}
            open={open}
            variant="block"
            size={
              measured && total
                ? {
                    // The wrapper's 1 px padding is not the card's.
                    width: (measured.width * span) / columns - 2,
                    height: ((bottom - top) * measured.height) / total - 1,
                  }
                : undefined
            }
          />
        </div>
      ))}
      {layout.more.map(({ segments: hidden, top, bottom, column, columns }) => {
        const from = meetingStart(new Date(start + top * MINUTE).toISOString(), zone);
        const count = hidden.length;
        const what =
          count === 1
            ? t`${count} more meeting from ${from}`
            : t`${count} more meetings from ${from}`;
        return (
          <div
            key={`more-${top}`}
            className="absolute z-10 px-px pb-px"
            style={{
              top: rem(top),
              height: rem(bottom - top),
              insetInlineStart: `${(column * 100) / columns}%`,
              inlineSize: `${100 / columns}%`,
            }}
          >
            <MoreEntries
              title={`${what[0]?.toUpperCase()}${what.slice(1)}`}
              hiddenRecordIds={hidden.flatMap(({ item }) => (item.id ? [item.id] : []))}
              count={count}
              text={`+${count}`}
              label={t`Show ${what}`}
              className="size-full content-start rounded border border-border bg-background text-center font-semibold text-foreground"
            >
              <PanelList items={hidden.map(({ item }) => item)} zone={zone} open={open} />
            </MoreEntries>
          </div>
        );
      })}
      {today === date && currentMinute >= 0 && currentMinute < total ? (
        <hr
          aria-label={t`Current time`}
          className="pointer-events-none absolute inset-x-0 z-20 m-0 border-t-2 border-accent before:absolute before:start-0 before:-top-[5px] before:size-2 before:rounded-full before:bg-accent"
          style={{ top: rem(currentMinute) }}
        />
      ) : null}
    </section>
  );
}

/**
 * The bars of a row's first `lanes` lanes, in the all-day row or a Month
 * week, each square on a side that continues. `firstColumn` is the grid
 * column of the row's first date.
 */
export function DayBars({
  row,
  lanes,
  firstColumn,
  zone,
  open,
}: {
  row: DayRowLayout;
  lanes: number;
  firstColumn: number;
  zone: string;
  open: (id: string) => void;
}) {
  return row.segments.map(({ item, start, span, lane, continuesBefore, continuesAfter }) =>
    lane < lanes ? (
      <div
        key={item.key}
        className={cn(
          'pointer-events-auto z-10 min-w-0',
          !continuesBefore && 'ps-0.5',
          !continuesAfter && 'pe-0.5',
        )}
        style={{ gridColumn: `${start + firstColumn} / span ${span}`, gridRow: lane + 1 }}
      >
        <MeetingCard
          item={item}
          zone={zone}
          open={open}
          variant="bar"
          continues={{ before: continuesBefore, after: continuesAfter }}
        />
      </div>
    ) : null,
  );
}

/** Every day item on the visible dates, once. */
export function dayItems(days: CalendarDayData[]) {
  const seen = new Map<string, Meeting>();
  for (const { items } of days)
    for (const item of items) if (isDayItem(item) && !seen.has(item.key)) seen.set(item.key, item);
  return [...seen.values()];
}

export function TimedGrid({
  days,
  heading,
  zone,
  now,
  today,
  open,
  schedule,
  showDay,
  scroll,
}: {
  days: CalendarDayData[];
  heading: string;
  zone: string;
  now: Date;
  today: string;
  open: (id: string) => void;
  /** Opens "Ask agent to schedule" from a click or drag on free time. */
  schedule?: (slot: Slot) => void;
  /** Week view: a day header opens that day. */
  showDay?: (date: string) => void;
  scroll: { current: number | undefined };
}) {
  const { t, i18n } = useLingui();
  const scroller = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const midnight = el.querySelector<HTMLElement>('[data-time-grid-start]');
    const workday = midnight?.children.item(8);
    el.scrollTop =
      scroll.current ??
      (workday && midnight
        ? workday.getBoundingClientRect().top - midnight.getBoundingClientRect().top
        : 0);
    return () => {
      scroll.current = el.scrollTop;
    };
  }, [scroll]);
  const dates = useMemo(() => days.map(({ date }) => date), [days]);
  const row = useMemo(() => layoutDayRow(dates, dayItems(days), zone), [dates, days, zone]);
  // The row goes back to two lanes when the visible dates change.
  const range = `${dates[0]}:${dates.length}`;
  const [expanded, setExpanded] = useState(false);
  const [shownRange, setShownRange] = useState(range);
  if (shownRange !== range) {
    setShownRange(range);
    setExpanded(false);
  }
  const hidden = row.segments.filter(({ lane }) => lane >= ALL_DAY_LANES).length;
  const lanes = Math.max(1, expanded ? row.lanes : Math.min(row.lanes, ALL_DAY_LANES));
  const single = days.length === 1;
  const transitionDay =
    single && (days[0]?.end ?? 0) - (days[0]?.start ?? 0) !== regularDay * MINUTE;
  return (
    <section
      ref={scroller}
      aria-label={heading}
      className="min-h-0 flex-1 overflow-auto overscroll-contain contain-paint will-change-transform"
    >
      <div
        className="grid min-h-full content-start"
        style={{
          gridTemplateColumns: `4.5rem repeat(${days.length}, minmax(${single ? '0' : '7rem'}, 1fr))`,
        }}
      >
        {/* The day headers and the collapsed all-day row stay pinned while the hours scroll
            under them. Expanded, the row has no height limit, so it scrolls with the hours
            and only the headers stay pinned. */}
        <div
          className={
            expanded ? 'contents' : 'sticky top-0 z-30 col-span-full grid grid-cols-subgrid bg-card'
          }
        >
          <div
            className={cn(
              'col-span-full grid grid-cols-subgrid border-b border-border bg-card',
              expanded && 'sticky top-0 z-30',
            )}
          >
            <div aria-hidden className="sticky start-0 border-e border-border bg-card" />
            {days.map(({ date }) => {
              const isToday = today === date;
              const full = dateLabel(date, { dateStyle: 'full' }, i18n);
              const face = (
                <>
                  <span
                    aria-hidden
                    className={cn(
                      'text-[10px] font-semibold tracking-wide uppercase',
                      isToday ? 'text-accent' : 'text-muted-foreground',
                    )}
                  >
                    {dateLabel(date, { weekday: 'short' }, i18n)}
                  </span>
                  <span
                    aria-hidden
                    className={cn(
                      'flex size-8 items-center justify-center rounded-full text-lg leading-none tabular-nums',
                      isToday
                        ? 'bg-accent font-semibold text-accent-foreground'
                        : 'text-foreground',
                    )}
                  >
                    {Number(date.slice(-2))}
                  </span>
                </>
              );
              return (
                <h3
                  key={date}
                  aria-current={isToday ? 'date' : undefined}
                  className="flex border-e border-border px-1 py-1 last:border-e-0"
                >
                  {showDay && !single ? (
                    <button
                      type="button"
                      aria-label={t`Open ${full}`}
                      onClick={() => showDay(date)}
                      className="flex flex-col items-center rounded-md px-1.5 py-0.5 hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring"
                    >
                      {face}
                    </button>
                  ) : (
                    <span className="flex flex-col items-center px-1.5 py-0.5">
                      {face}
                      <span className="sr-only">{full}</span>
                    </span>
                  )}
                </h3>
              );
            })}
          </div>
          <section
            className="col-span-full grid grid-cols-subgrid auto-rows-[1.25rem] gap-y-0.5 border-b border-border bg-card py-1"
            aria-label={t`All-day meetings`}
          >
            <div
              className="sticky start-0 z-20 col-start-1 row-start-1 flex flex-col items-start gap-0.5 border-e border-border bg-card px-2 py-1 text-[10px] text-muted-foreground"
              style={{ gridRowEnd: lanes + 1 }}
            >
              <span aria-hidden>
                <Trans>All day</Trans>
              </span>
              {hidden || expanded ? (
                <button
                  type="button"
                  aria-expanded={expanded}
                  aria-label={
                    expanded
                      ? t`Show less`
                      : hidden === 1
                        ? t`Show ${hidden} more all-day event`
                        : t`Show ${hidden} more all-day events`
                  }
                  onClick={() => {
                    // The expanded row scrolls with the hours: bring it into view.
                    if (!expanded) scroller.current?.scrollTo({ top: 0 });
                    setExpanded(!expanded);
                  }}
                  className="-mx-1 rounded px-1 font-medium text-foreground hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring"
                >
                  {expanded ? t`Show less` : t`+${hidden} more`}
                </button>
              ) : null}
            </div>
            {days.map(({ date }, index) => (
              <div
                key={date}
                aria-hidden
                className="row-start-1 border-e border-border last:border-e-0"
                style={{ gridColumnStart: index + 2, gridRowEnd: lanes + 1 }}
              />
            ))}
            <DayBars row={row} lanes={lanes} firstColumn={2} zone={zone} open={open} />
          </section>
        </div>
        <div className="col-span-full grid grid-cols-subgrid">
          <div
            aria-hidden
            data-time-grid-start
            className="sticky start-0 z-20 border-e border-border bg-card text-[10px] text-muted-foreground"
          >
            {hourLabels.map(({ hour, label }) => (
              <div key={hour} className="h-12 border-b border-border/60 px-2 pt-0.5 tabular-nums">
                {transitionDay ? null : label}
              </div>
            ))}
          </div>
          {days.map((day) => (
            <TimedDay
              key={day.date}
              day={day}
              zone={zone}
              today={today}
              now={now}
              maxColumns={single ? DAY_COLUMNS : undefined}
              open={open}
              schedule={schedule}
            />
          ))}
        </div>
      </div>
    </section>
  );
}
