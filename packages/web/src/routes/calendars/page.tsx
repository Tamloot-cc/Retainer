import {
  type CalendarResult,
  calendarDayStart,
  GOOGLE_CALENDAR_REGISTRATION_ID,
} from '@retainer/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { account as accountApi } from '../../api/account.js';
import { api, useWorkspace } from '../../api/client.js';
import { CalendarDay, CalendarHeader, MonthGrid } from '../../ui/calendar.js';
import { cn } from '../../ui/core.js';
import { Button, Notice, Page } from '../../ui/index.js';
import { RecordSheet } from '../records/record-view.js';
import { QueryError } from '../state.js';
import { clockTime } from '../views/views-state.js';

const connectText = 'Connect Google Calendar to see your meetings here';

type Period = 'day' | 'week' | 'month';
type Calendar = CalendarResult['calendars'][number];
type Item = {
  key: string;
  id?: string;
  label: string;
  calendar: Calendar;
  color: string;
  from: string;
  to: string;
  allDay?: boolean;
  dates?: [string, string];
};
const colors = [
  'border-blue-400 bg-blue-500/12',
  'border-violet-400 bg-violet-500/12',
  'border-emerald-500 bg-emerald-500/12',
  'border-amber-500 bg-amber-500/12',
  'border-pink-400 bg-pink-500/12',
];
const periodOrder = ['day', 'week', 'month'] as const;
const hours = Array.from({ length: 24 }, (_, hour) => hour);
const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
const civil = (date: Date | string, timeZone = zone) =>
  new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone,
  }).format(new Date(date));
const utcDate = (date: string) => new Date(`${date}T00:00:00Z`);
const stepDay = (date: string, offset: number) =>
  new Date(+utcDate(date) + offset * 86400_000).toISOString().slice(0, 10);
const firstOfWeek = (date: string) => stepDay(date, -((utcDate(date).getUTCDay() + 6) % 7));
const dateLabel = (date: string, options: Intl.DateTimeFormatOptions) =>
  utcDate(date).toLocaleDateString(undefined, { ...options, timeZone: 'UTC' });
const calendarColor = (index: number) => colors[index % colors.length] ?? (colors[0] as string);

/** When a calendar last synced, or why it has not. */
function syncLabel(item: Calendar, member: string | undefined) {
  if (item.freshness === 'not_ready')
    return item.owner === member ? 'Syncing your calendar' : 'Calendar not ready';
  if (item.freshness === 'stale')
    return `Last synced ${new Date(item.syncedAt as string).toLocaleString()} · Calendar needs to sync`;
  return item.syncedAt ? `Last synced ${new Date(item.syncedAt).toLocaleString()}` : 'Current';
}

function range(selected: string, period: Period) {
  if (period === 'day') return [selected];
  if (period === 'week')
    return Array.from({ length: 7 }, (_, i) => stepDay(firstOfWeek(selected), i));
  const first = `${selected.slice(0, 7)}-01`;
  const start = firstOfWeek(first);
  const end = new Date(
    Date.UTC(utcDate(first).getUTCFullYear(), utcDate(first).getUTCMonth() + 1, 0),
  )
    .toISOString()
    .slice(0, 10);
  const after = stepDay(firstOfWeek(end), 7);
  const days: string[] = [];
  for (let current = start; current < after; current = stepDay(current, 1)) days.push(current);
  return days;
}

function calendarItems(calendars: Calendar[]): Item[] {
  return calendars
    .flatMap((calendar, index) => {
      const color = calendarColor(index);
      return [
        ...(calendar.entries ?? []).map((entry) => ({
          key: `${calendar.id}:${entry.id}`,
          id: entry.id,
          label: entry.title,
          calendar,
          color,
          from: entry.startsAt,
          to: entry.endsAt,
          allDay: entry.allDay,
          dates: entry.allDay
            ? ([
                civil(entry.startsAt, entry.timeZone ?? 'UTC'),
                civil(entry.endsAt, entry.timeZone ?? 'UTC'),
              ] as [string, string])
            : undefined,
        })),
        ...(calendar.busyBlocks ?? []).map((block) => ({
          key: `${calendar.id}:${block.start}`,
          label: 'Busy',
          calendar,
          color,
          from: block.start,
          to: block.end,
        })),
      ];
    })
    .sort((a, b) => a.from.localeCompare(b.from));
}

function blocksForDay(items: Item[], day: string) {
  const from = calendarDayStart(day, zone);
  const to = calendarDayStart(stepDay(day, 1), zone);
  return items.filter((item) =>
    item.dates
      ? item.dates[0] <= day && item.dates[1] > day
      : item.from < to && (item.to > from || (item.from === item.to && item.from === from)),
  );
}

function ItemCard({
  item,
  open,
  compact = false,
}: {
  item: Item;
  open: (id: string) => void;
  compact?: boolean;
}) {
  const time = item.allDay ? 'All day' : clockTime(item.from);
  const text = (
    <>
      <span className="block truncate font-medium">{item.label}</span>
      {!compact ? (
        <time className="block text-xs text-muted-foreground" dateTime={item.from}>
          {time}
        </time>
      ) : null}
    </>
  );
  const style = cn(
    'block w-full min-w-0 rounded border-s-2 px-1.5 py-0.5 text-start text-xs',
    item.color,
  );
  if (!item.id)
    return (
      <div
        className={cn(style, 'border-dashed')}
        title={`From ${item.calendar.name}. Only the time is shared.`}
      >
        {text}
        <span className="sr-only">Only the time is shared.</span>
      </div>
    );
  const id = item.id;
  return (
    <button
      type="button"
      onClick={() => open(id)}
      className={cn(style, 'hover:brightness-110 focus-visible:outline-ring')}
      aria-label={`${item.label}, ${time}, ${item.calendar.name}`}
      data-record-sheet-trigger={id}
      title={item.label}
    >
      {text}
    </button>
  );
}

function minutes(iso: string) {
  const value = new Date(iso);
  return value.getHours() * 60 + value.getMinutes();
}

function TimedDay({
  day,
  items,
  now,
  open,
}: {
  day: string;
  items: Item[];
  now: Date;
  open: (id: string) => void;
}) {
  const dayStart = calendarDayStart(day, zone);
  const dayEnd = calendarDayStart(stepDay(day, 1), zone);
  const timed = items
    .filter((item) => !item.allDay)
    .map((item) => {
      const start = item.from < dayStart ? 0 : minutes(item.from);
      const end = item.to >= dayEnd ? 1440 : minutes(item.to);
      return { item, start, end: Math.min(1440, Math.max(start + 20, end)), lane: 0 };
    });
  const lanes: number[] = [];
  for (const block of timed) {
    let lane = lanes.findIndex((end) => end <= block.start);
    if (lane < 0) lane = lanes.length;
    block.lane = lane;
    lanes[lane] = block.end;
  }
  const width = 100 / Math.max(lanes.length, 1);
  return (
    <div className="row-span-3 grid min-w-0 grid-rows-subgrid border-e border-border">
      <h3
        aria-current={day === civil(now) ? 'date' : undefined}
        className={cn(
          'border-b border-border px-2 py-2 text-xs font-semibold',
          day === civil(now) && 'bg-primary/10 text-primary',
        )}
      >
        {dateLabel(day, { weekday: 'short', month: 'short', day: 'numeric' })}
      </h3>
      <div className="min-h-7 space-y-0.5 border-b border-border p-1">
        {items
          .filter((item) => item.allDay)
          .map((item) => (
            <ItemCard key={item.key} item={item} open={open} compact />
          ))}
      </div>
      <div className="relative h-[72rem]">
        {hours.map((hour) => (
          <div
            key={hour}
            className="h-12 border-b border-border/70 text-[10px] text-muted-foreground"
          >
            {hour % 2 === 0 ? (
              <span className="px-1">
                {new Date(2000, 0, 1, hour).toLocaleTimeString(undefined, { hour: 'numeric' })}
              </span>
            ) : null}
          </div>
        ))}
        {timed.map(({ item, start, end, lane }) => (
          <div
            key={item.key}
            className="absolute overflow-auto rounded bg-background px-0.5"
            style={{
              insetBlockStart: `${start / 14.4}%`,
              blockSize: `${(end - start) / 14.4}%`,
              insetInlineStart: `${lane * width}%`,
              inlineSize: `${width}%`,
            }}
          >
            <ItemCard item={item} open={open} compact={end - start < 40} />
          </div>
        ))}
        {day === civil(now) ? (
          <hr
            aria-label="Current time"
            className="pointer-events-none absolute inset-x-0 z-10 border-t-2 border-primary"
            style={{ insetBlockStart: `${minutes(now.toISOString()) / 14.4}%` }}
          />
        ) : null}
      </div>
    </div>
  );
}

export function CalendarsPage() {
  const { session } = useWorkspace();
  const [period, setPeriod] = useState<Period>('week');
  const [selected, setSelected] = useState(() => civil(new Date()));
  const [now, setNow] = useState(() => new Date());
  const [teammates, setTeammates] = useState<string[]>([]);
  const [entry, setEntry] = useState<string>();
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const member = session.actor.type === 'user' ? session.actor.id : undefined;
  const members = [...new Set([...(member ? [member] : []), ...teammates])];
  const workspace = session.workspace.id;
  const team = useQuery({
    queryKey: [workspace, 'calendar-members'],
    queryFn: () => accountApi.members(workspace),
    enabled: !!member && session.person,
  });
  const days = range(selected, period);
  const first = days[0] as string;
  const last = days.at(-1) as string;
  const from = calendarDayStart(first, zone);
  const to = calendarDayStart(stepDay(last, 1), zone);
  const calendar = useQuery({
    queryKey: [workspace, 'calendars', from, to, members],
    queryFn: ({ signal }) =>
      api.getCalendar({ from, to, ...(members.length ? { members } : {}) }, signal),
    refetchInterval: 60_000,
  });
  const installs = useQuery({
    queryKey: [workspace, 'calendar-extensions'],
    queryFn: () => api.extensions(),
  });
  const installed = installs.data?.installations.find(
    (item) => item.registrationId === GOOGLE_CALENDAR_REGISTRATION_ID,
  );
  const calendars = calendar.data?.calendars ?? [];
  const items = calendarItems(calendars);
  const others = team.data?.members.filter((item) => item.userId !== member) ?? [];
  const heading =
    period === 'month'
      ? dateLabel(selected, { month: 'long', year: 'numeric' })
      : period === 'day'
        ? dateLabel(selected, { month: 'long', day: 'numeric', year: 'numeric' })
        : `${dateLabel(first, { month: 'short', day: 'numeric' })} – ${dateLabel(last, { month: 'short', day: 'numeric', year: 'numeric' })}`;
  const move = (direction: number) => {
    if (period !== 'month') setSelected(stepDay(selected, direction * (period === 'week' ? 7 : 1)));
    else {
      const date = utcDate(selected);
      setSelected(
        new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + direction, 1))
          .toISOString()
          .slice(0, 10),
      );
    }
  };
  return (
    <Page title="Calendar" description={zone}>
      <div className="space-y-3">
        <div className="rounded-md border border-border">
          <CalendarHeader
            title={heading}
            period={period}
            onPrevious={() => move(-1)}
            onNext={() => move(1)}
            onToday={() => setSelected(civil(now))}
          >
            <fieldset className="flex min-w-0">
              <legend className="sr-only">Calendar view</legend>
              {periodOrder.map((option) => (
                <Button
                  key={option}
                  size="small"
                  variant={option === period ? 'outline' : 'ghost'}
                  aria-pressed={option === period}
                  onClick={() => setPeriod(option)}
                  className="capitalize"
                >
                  {option}
                </Button>
              ))}
            </fieldset>
          </CalendarHeader>
          <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-xs">
            <span className="font-semibold">My calendar</span>
            {teammates.map((id) => {
              const name = others.find((item) => item.userId === id)?.name;
              return (
                <Button
                  key={id}
                  variant="outline"
                  size="small"
                  onClick={() => setTeammates(teammates.filter((item) => item !== id))}
                  aria-label={`Remove ${name ?? 'teammate'} calendar`}
                >
                  {name} ×
                </Button>
              );
            })}
            {others.length ? (
              <select
                aria-label="Add teammate calendar"
                value=""
                className="max-w-full rounded border border-border bg-card p-1"
                onChange={(event) => {
                  if (event.target.value) setTeammates([...teammates, event.target.value]);
                }}
              >
                <option value="">Add teammate</option>
                {others
                  .filter((item) => !teammates.includes(item.userId))
                  .map((item) => (
                    <option key={item.userId} value={item.userId} disabled={members.length >= 20}>
                      {item.name}
                    </option>
                  ))}
              </select>
            ) : null}
          </div>
          {calendar.isError ? (
            <QueryError error={calendar.error} retry={() => void calendar.refetch()} />
          ) : null}
          {calendar.isPending ? <Notice>Loading calendar…</Notice> : null}
          {calendar.data && !calendars.some((item) => item.owner === member && item.connected) ? (
            <Notice>
              {installed ? (
                <Link
                  to="/extensions/$id"
                  params={{ id: installed.id }}
                  search={{ tab: 'connections' }}
                >
                  {connectText}
                </Link>
              ) : (
                <Link to="/extensions">{connectText}</Link>
              )}
            </Notice>
          ) : null}
          {calendars.length ? (
            <ul
              aria-label="Calendar sync status"
              className="flex flex-wrap gap-x-4 gap-y-1 border-b border-border px-3 py-2 text-xs"
            >
              {calendars.map((item, index) => (
                <li key={item.id} className={cn('border-s-2 ps-2', calendarColor(index))}>
                  <strong>{item.name}</strong>
                  {' · '}
                  {syncLabel(item, member)}
                </li>
              ))}
            </ul>
          ) : null}
          {period === 'month' ? (
            <MonthGrid
              label={heading}
              weekdays={days.slice(0, 7).map((day) => dateLabel(day, { weekday: 'short' }))}
            >
              {days.map((day) => (
                <CalendarDay
                  key={day}
                  id={day}
                  label={dateLabel(day, { dateStyle: 'full' })}
                  day={Number(day.slice(-2))}
                  outside={day.slice(0, 7) !== selected.slice(0, 7)}
                  today={day === civil(now)}
                  locked
                >
                  {blocksForDay(items, day).map((item) => (
                    <ItemCard key={item.key} item={item} open={setEntry} compact />
                  ))}
                </CalendarDay>
              ))}
            </MonthGrid>
          ) : (
            <section aria-label={heading} className="max-h-[70dvh] overflow-auto">
              <div
                className="grid grid-rows-[auto_auto_72rem]"
                style={{
                  gridTemplateColumns: `repeat(${days.length}, minmax(${days.length === 1 ? '0' : '8rem'}, 1fr))`,
                }}
              >
                {days.map((day) => (
                  <TimedDay
                    key={day}
                    day={day}
                    items={blocksForDay(items, day)}
                    now={now}
                    open={setEntry}
                  />
                ))}
              </div>
            </section>
          )}
        </div>
      </div>
      {entry ? <RecordSheet id={entry} onClose={() => setEntry(undefined)} readOnly /> : null}
    </Page>
  );
}
