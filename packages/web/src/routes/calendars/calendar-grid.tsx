import { Close as PopoverClose } from '@radix-ui/react-popover';
import { useLayoutEffect, useMemo, useRef } from 'react';
import { categoryColor } from '../../ui/colors.js';
import { cn } from '../../ui/core.js';
import {
  allDaySpans,
  type CalendarDayData,
  dateLabel,
  type Meeting,
  MINUTE,
  meetingStart,
  meetingTimeLabel,
  meetingTitle,
  placeMeetings,
  timedBlocks,
} from './calendar-model.js';

const rem = (minutes: number) => `${minutes / 20}rem`;
const regularDay = 24 * 60;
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

export function MeetingCard({
  item,
  zone,
  open,
  compact,
  grid,
  inPanel,
}: {
  item: Meeting;
  zone: string;
  open: (id: string) => void;
  compact?: boolean;
  grid?: boolean;
  inPanel?: boolean;
}) {
  const time = meetingTimeLabel(item, zone);
  const names = item.calendars.map(({ name }) => name).join(', ');
  const contents = (
    <div className={cn('min-w-0', compact && !item.allDay && 'flex items-baseline gap-1.5')}>
      <span className="block min-w-0 truncate font-semibold">{item.label}</span>
      {compact && !item.allDay ? (
        <time
          dateTime={item.from}
          className="hidden shrink-0 text-[10px] tabular-nums @min-[5.5rem]:inline"
        >
          <span className="@min-[13rem]:hidden">{meetingStart(item.from, zone)}</span>
          <span className="hidden @min-[13rem]:inline">{time}</span>
        </time>
      ) : null}
      {compact ? null : (
        <span className="block truncate text-[11px] opacity-85">
          <time dateTime={item.from}>{time}</time>
          {' · '}
          {names}
        </span>
      )}
    </div>
  );
  const classes = cn(
    '@container block w-full min-w-0 overflow-hidden rounded border border-s-2 px-1.5 py-0.5 text-start text-xs leading-tight',
    grid && 'h-full content-start',
  );
  if (!item.id) {
    return (
      <div
        className={cn(
          classes,
          'border-dashed border-muted-foreground/30 bg-muted text-muted-foreground',
          grid && 'bg-muted/75',
        )}
        title={`From ${names}. Only the time is shared.`}
      >
        {contents}
        <span className="sr-only">Only the time is shared. {compact ? names : ''}</span>
      </div>
    );
  }
  const id = item.id;
  const button = (
    <button
      type="button"
      data-color={categoryColor(item.calendars[0]?.id ?? '')}
      data-record-sheet-trigger={id}
      aria-label={meetingTitle(item, time)}
      title={meetingTitle(item, time)}
      onClick={() => open(id)}
      className={cn(
        classes,
        'category-tag border-transparent border-s-[var(--category-fg)] hover:brightness-95 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring dark:hover:brightness-110',
      )}
    >
      {contents}
    </button>
  );
  return inPanel ? <PopoverClose asChild>{button}</PopoverClose> : button;
}

function TimedDay({
  day,
  zone,
  now,
  today,
  open,
  select,
}: {
  day: CalendarDayData;
  zone: string;
  now: Date;
  today: string;
  open: (id: string) => void;
  select?: (instant: number) => void;
}) {
  const { start, end, items, date } = day;
  const total = (end - start) / MINUTE;
  const transition = total !== regularDay;
  const { busy, meetings } = useMemo(() => {
    const blocks = timedBlocks(items, start, end);
    return { busy: blocks.filter(({ item }) => !item.id), meetings: placeMeetings(blocks, total) };
  }, [items, start, end, total]);
  const currentMinute = (+now - start) / MINUTE;
  return (
    <section
      aria-label={dateLabel(date, { dateStyle: 'full' })}
      className={cn(
        'relative min-w-0 self-start border-e border-border last:border-e-0',
        today === date && 'bg-primary/5',
      )}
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
        <div
          key={item.key}
          className="pointer-events-none absolute inset-x-0.5"
          style={{ top: rem(top), height: rem(bottom - top) }}
        >
          <MeetingCard item={item} zone={zone} open={open} compact={bottom - top < 45} grid />
        </div>
      ))}
      {select && total > 0 ? (
        <button
          type="button"
          tabIndex={-1}
          aria-label={`Choose a time on ${dateLabel(date, { dateStyle: 'full' })}`}
          className="absolute inset-0 w-full cursor-crosshair focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            const minute = event.detail
              ? ((event.clientY - rect.top) / rect.height) * total
              : 9 * 60;
            const offset = Math.max(0, Math.min(total - 30, Math.floor(minute / 30) * 30));
            select(start + offset * MINUTE);
          }}
        />
      ) : null}
      {meetings.map(({ item, top, bottom, lane, columns }) => (
        <div
          key={item.key}
          className="absolute z-10 px-0.5"
          style={{
            top: rem(top),
            height: rem(bottom - top),
            insetInlineStart: `${(lane * 100) / columns}%`,
            inlineSize: `${100 / columns}%`,
          }}
        >
          <MeetingCard item={item} zone={zone} open={open} compact={bottom - top < 47} grid />
        </div>
      ))}
      {today === date && currentMinute >= 0 && currentMinute < total ? (
        <hr
          aria-label="Current time"
          className="pointer-events-none absolute inset-x-0 z-10 m-0 border-t border-primary before:absolute before:start-0 before:-top-1 before:size-2 before:rounded-full before:bg-primary"
          style={{ top: rem(currentMinute) }}
        />
      ) : null}
    </section>
  );
}

export function TimedGrid({
  days,
  heading,
  zone,
  now,
  today,
  open,
  select,
  scroll,
}: {
  days: CalendarDayData[];
  heading: string;
  zone: string;
  now: Date;
  today: string;
  open: (id: string) => void;
  select?: (instant: number) => void;
  scroll: { current: number | undefined };
}) {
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
  const allDay = useMemo(() => allDaySpans(days), [days]);
  const lanes = Math.max(1, ...allDay.map(({ lane }) => lane + 1));
  const transitionDay =
    days.length === 1 && (days[0]?.end ?? 0) - (days[0]?.start ?? 0) !== regularDay * MINUTE;
  return (
    <section
      ref={scroller}
      aria-label={heading}
      className="min-h-0 flex-1 overflow-auto overscroll-contain contain-paint will-change-transform"
    >
      <div
        className="grid min-h-full content-start"
        style={{
          gridTemplateColumns: `4.5rem repeat(${days.length}, minmax(${days.length === 1 ? '0' : '7rem'}, 1fr))`,
        }}
      >
        <div className="sticky top-0 z-30 col-span-full grid grid-cols-subgrid border-b border-border bg-card">
          <div aria-hidden className="sticky start-0 border-e border-border bg-card" />
          {days.map(({ date }) => (
            <h3
              key={date}
              aria-current={today === date ? 'date' : undefined}
              className={cn(
                'border-e border-border px-2 py-2 text-xs font-semibold last:border-e-0',
                today === date && 'bg-primary/10',
              )}
            >
              {dateLabel(date, { weekday: 'short', month: 'short', day: 'numeric' })}
            </h3>
          ))}
        </div>
        <section
          className="col-span-full grid grid-cols-subgrid auto-rows-[minmax(1.625rem,auto)] border-b border-border bg-card py-0.5"
          aria-label="All-day meetings"
        >
          <div
            aria-hidden
            className="sticky start-0 z-20 col-start-1 row-start-1 border-e border-border bg-card px-2 py-1.5 text-[10px] text-muted-foreground"
            style={{ gridRowEnd: lanes + 1 }}
          >
            All day
          </div>
          {days.map(({ date }, index) => (
            <div
              key={date}
              aria-hidden
              className={cn(
                'row-start-1 border-e border-border last:border-e-0',
                today === date && 'bg-primary/5',
              )}
              style={{ gridColumnStart: index + 2, gridRowEnd: lanes + 1 }}
            />
          ))}
          {allDay.map(({ item, first, last, lane }) => (
            <div
              key={item.key}
              className="z-10 p-0.5"
              style={{ gridColumn: `${first + 2} / ${last + 3}`, gridRow: lane + 1 }}
            >
              <MeetingCard item={item} zone={zone} open={open} compact />
            </div>
          ))}
        </section>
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
              open={open}
              select={select}
            />
          ))}
        </div>
      </div>
    </section>
  );
}
