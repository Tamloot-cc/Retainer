import { GOOGLE_CALENDAR_REGISTRATION_ID, isIanaTimeZone } from '@retainer/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { CalendarPlus, Check, CircleAlert, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { account as accountApi } from '../../api/account.js';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { CalendarDay, CalendarHeader, MonthGrid, MoreEntries } from '../../ui/calendar.js';
import { categoryColor } from '../../ui/colors.js';
import { ColorDot } from '../../ui/identity.js';
import { Button, Notice, Page } from '../../ui/index.js';
import { RecordSheet } from '../records/record-view.js';
import { QueryError } from '../state.js';
import { Agenda } from './agenda.js';
import { MeetingCard, TimedGrid } from './calendar-grid.js';
import {
  browserZone,
  type Calendar,
  type CalendarPeriod,
  calendarDays,
  calendarItems,
  calendarQuery,
  civil,
  dateLabel,
  moveDate,
  type Slot,
  slotDefaults,
  utcDate,
  visibleDates,
} from './calendar-model.js';
import { ScheduleDialog } from './schedule-dialog.js';

const connectText = 'Connect Google Calendar to see your meetings here';
const reconnectText = 'Google Calendar stopped syncing. Reconnect it to see your meetings here';
const periods = ['month', 'week', 'day', 'agenda'] as const;
const rangeLabel = { month: 'month', week: 'week', day: 'day', agenda: 'week' } as const;

function syncLabel(item: Calendar, member: string | undefined, zone: string) {
  if (item.needsReconnect)
    return item.owner === member ? 'Not syncing: reconnect your calendar' : 'Not syncing';
  if (item.freshness === 'not_ready')
    return item.owner === member ? 'Syncing your calendar' : 'Calendar not ready';
  const last = item.syncedAt
    ? new Date(item.syncedAt).toLocaleString(undefined, { timeZone: zone })
    : null;
  if (item.freshness === 'stale')
    return last ? `Last synced ${last} · Calendar needs to sync` : 'Calendar needs to sync';
  return last ? `Last synced ${last}` : 'Current';
}

const emptyCalendars: Calendar[] = [];

export function CalendarsPage() {
  const { session } = useWorkspace();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [period, setPeriod] = useState<CalendarPeriod>(() =>
    window.matchMedia?.('(max-width: 47.99rem)').matches ? 'agenda' : 'week',
  );
  const [zone, setZone] = useState(browserZone);
  const [selected, setSelected] = useState(() => civil(new Date(), browserZone));
  const [now, setNow] = useState(() => new Date());
  const [teammates, setTeammates] = useState<string[]>([]);
  const [entry, setEntry] = useState<string>();
  const [slot, setSlot] = useState<Slot>();
  const scheduleOpener = useRef<HTMLElement | null>(null);
  const scroll = useRef<number | undefined>(undefined);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const member = session.actor.type === 'user' ? session.actor.id : undefined;
  const members = useMemo(
    () => [...new Set([...(member ? [member] : []), ...teammates])].sort(),
    [member, teammates],
  );
  const workspace = session.workspace.id;
  const team = useQuery({
    queryKey: [workspace, 'calendar-members'],
    queryFn: () => accountApi.members(workspace),
    enabled: !!member && session.person,
  });
  const dates = useMemo(() => visibleDates(selected, period), [selected, period]);
  const first = dates[0] as string;
  const last = dates.at(-1) as string;
  const query = useMemo(
    () => calendarQuery(workspace, dates, zone, members),
    [workspace, dates, zone, members],
  );
  const calendar = useQuery(query);
  useEffect(() => {
    if ((period !== 'week' && period !== 'agenda') || calendar.isError || !calendar.data) return;
    const neighbors = [-1, 1].map((direction) => {
      const day = moveDate(selected, period, direction);
      return calendarQuery(workspace, visibleDates(day, period), zone, members);
    });
    const timer = window.setTimeout(() => {
      for (const neighbor of neighbors) void queryClient.prefetchQuery(neighbor);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [calendar.data, calendar.isError, selected, period, workspace, zone, members, queryClient]);

  const installs = useQuery({
    queryKey: [workspace, 'calendar-extensions'],
    queryFn: () => api.extensions(),
  });
  const installed = installs.data?.installations.find(
    (item) => item.registrationId === GOOGLE_CALENDAR_REGISTRATION_ID,
  );
  const calendars = calendar.data?.calendars ?? emptyCalendars;
  const own = calendars.filter((item) => item.owner === member);
  const ownConnected = own.some((item) => item.connected && !item.needsReconnect);
  const ownNeedsReconnect = own.some((item) => item.needsReconnect);
  const availableZones = useMemo(
    () => [
      ...new Set(
        calendars.flatMap((item) =>
          item.timeZone && isIanaTimeZone(item.timeZone) ? [item.timeZone] : [],
        ),
      ),
    ],
    [calendars],
  );
  const zones = [...new Set([browserZone, zone, ...availableZones])];
  const items = useMemo(() => calendarItems(calendars, member), [calendars, member]);
  const days = useMemo(() => calendarDays(dates, zone, items), [dates, zone, items]);
  const others = team.data?.members.filter((item) => item.userId !== member) ?? [];
  const addable = others.filter((item) => !teammates.includes(item.userId));
  const today = civil(now, zone);
  const heading =
    period === 'month'
      ? dateLabel(selected, { month: 'long', year: 'numeric' })
      : period === 'day'
        ? dateLabel(selected, { month: 'long', day: 'numeric', year: 'numeric' })
        : new Intl.DateTimeFormat(undefined, {
            month: 'short',
            day: 'numeric',
            year: 'numeric',
            timeZone: 'UTC',
          }).formatRange(utcDate(first), utcDate(last));
  const canSchedule = session.agentAvailable === true && canMutate(session);
  const openSchedule = (draft: Slot) => {
    scheduleOpener.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSlot(draft);
  };
  const availability = calendar.data?.availability ?? [];
  const unknown = availability.filter((item) => item.coverage === 'unknown');
  const coverageLabel = unknown
    .map(({ id, reason }) => {
      const name =
        id === member
          ? 'My calendar'
          : (others.find((item) => item.userId === id)?.name ??
            calendars.find((item) => item.id === id)?.name ??
            'Calendar');
      const message = {
        missing: 'unavailable',
        not_ready: 'syncing',
        stale: 'out of date',
        outside_window: 'outside its synced dates',
      }[reason];
      return `${name} (${message})`;
    })
    .join(', ');

  return (
    <Page title="Calendar" layout="fill">
      <div className="@container flex min-h-0 min-w-0 flex-1 flex-col">
        <CalendarHeader
          title={heading}
          period={rangeLabel[period]}
          responsive
          onPrevious={() => setSelected((date) => moveDate(date, period, -1))}
          onNext={() => setSelected((date) => moveDate(date, period, 1))}
          onToday={() => setSelected(civil(new Date(), zone))}
        >
          <fieldset className="flex rounded-md bg-muted p-0.5">
            <legend className="sr-only">Calendar view</legend>
            {periods.map((option) => (
              <Button
                key={option}
                size="small"
                variant="ghost"
                aria-pressed={option === period}
                onClick={() => setPeriod(option)}
                className="px-2 capitalize aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-xs"
              >
                {option}
              </Button>
            ))}
          </fieldset>
        </CalendarHeader>
        <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border px-3 py-2 text-xs md:px-5">
          <span className="font-semibold">My calendar</span>
          {teammates.map((id) => {
            const name = others.find((item) => item.userId === id)?.name ?? 'Teammate';
            const teammateCalendar = calendars.find((item) => item.owner === id);
            return (
              <Button
                key={id}
                variant="outline"
                size="small"
                onClick={() => setTeammates((list) => list.filter((item) => item !== id))}
                aria-label={`Remove ${name} calendar`}
              >
                {teammateCalendar ? <ColorDot color={categoryColor(teammateCalendar.id)} /> : null}
                {name} <X size={12} />
              </Button>
            );
          })}
          {addable.length ? (
            <select
              aria-label="Add teammate calendar"
              value=""
              className="max-w-full rounded border border-border bg-card p-1"
              onChange={(event) => {
                const id = event.currentTarget.value;
                if (id) setTeammates((list) => [...list, id]);
              }}
            >
              <option value="">Add teammate</option>
              {addable.map((item) => (
                <option key={item.userId} value={item.userId} disabled={members.length >= 20}>
                  {item.name}
                </option>
              ))}
            </select>
          ) : null}
          {zones.length > 1 ? (
            <select
              aria-label="Calendar time zone"
              value={zone}
              className="max-w-full rounded border border-border bg-card p-1"
              onChange={(event) => {
                const next = event.currentTarget.value;
                if (selected === today) setSelected(civil(now, next));
                setZone(next);
              }}
            >
              {zones.map((item) => (
                <option key={item}>{item}</option>
              ))}
            </select>
          ) : (
            <span className="text-muted-foreground">{zone}</span>
          )}
          {canSchedule ? (
            <Button
              variant="outline"
              size="small"
              className="@lg:ms-auto"
              onClick={() => openSchedule({ start: `${selected}T09:00`, end: `${selected}T09:30` })}
            >
              <CalendarPlus size={14} /> Ask agent to schedule
            </Button>
          ) : null}
        </div>
        {calendars.length ? (
          <ul
            aria-label="Calendar sync status"
            className="flex max-h-[18dvh] shrink-0 flex-wrap gap-x-4 gap-y-1 overflow-auto border-b border-border px-3 py-2 text-xs text-muted-foreground md:px-5"
          >
            {calendars.map((item) => (
              <li key={item.id} className="flex items-center gap-1.5">
                <ColorDot color={categoryColor(item.id)} />
                <strong className="font-medium text-foreground">{item.name}</strong>
                {item.freshness === 'fresh' ? (
                  <Check size={12} aria-hidden />
                ) : (
                  <CircleAlert size={12} aria-hidden />
                )}
                {syncLabel(item, member, zone)}
              </li>
            ))}
          </ul>
        ) : null}
        {calendar.isError ? (
          <QueryError error={calendar.error} retry={() => void calendar.refetch()} />
        ) : null}
        {calendar.isPending ? (
          <div className="p-3 md:px-5" role="status">
            <Notice>Loading calendar…</Notice>
          </div>
        ) : null}
        {calendar.data && !ownConnected ? (
          <div className="shrink-0 px-3 py-2 md:px-5">
            <Notice>
              {installed ? (
                <Link
                  to="/extensions/$id"
                  params={{ id: installed.id }}
                  search={{ tab: 'connections' }}
                >
                  {ownNeedsReconnect ? reconnectText : connectText}
                </Link>
              ) : (
                <Link to="/extensions">{connectText}</Link>
              )}
            </Notice>
          </div>
        ) : null}
        {coverageLabel ? (
          <p
            role="status"
            className="shrink-0 border-b border-border px-3 py-2 text-xs text-muted-foreground md:px-5"
          >
            Availability incomplete for {coverageLabel}.
          </p>
        ) : null}
        {calendar.data && period === 'agenda' ? (
          <Agenda
            days={days}
            zone={zone}
            today={today}
            open={setEntry}
            complete={availability.length > 0 && !unknown.length}
            showDay={(date) => {
              setSelected(date);
              setPeriod('day');
            }}
          />
        ) : null}
        {calendar.data && period === 'month' ? (
          <MonthGrid
            label={heading}
            weekdays={days.slice(0, 7).map(({ date }) => dateLabel(date, { weekday: 'short' }))}
          >
            {days.map(({ date, items }) => {
              const visible = items.length > 3 ? items.slice(0, 2) : items;
              const rest = items.slice(visible.length);
              const label = dateLabel(date, { dateStyle: 'full' });
              return (
                <CalendarDay
                  key={date}
                  id={date}
                  label={label}
                  day={Number(date.slice(-2))}
                  outside={date.slice(0, 7) !== selected.slice(0, 7)}
                  today={date === today}
                  locked
                  more={
                    rest.length ? (
                      <MoreEntries
                        title={label}
                        count={rest.length}
                        hiddenRecordIds={rest.flatMap(({ id }) => (id ? [id] : []))}
                      >
                        {items.map((item) => (
                          <MeetingCard
                            key={item.key}
                            item={item}
                            zone={zone}
                            open={setEntry}
                            inPanel
                          />
                        ))}
                      </MoreEntries>
                    ) : undefined
                  }
                >
                  {visible.map((item) => (
                    <MeetingCard key={item.key} item={item} zone={zone} open={setEntry} compact />
                  ))}
                </CalendarDay>
              );
            })}
          </MonthGrid>
        ) : null}
        {calendar.data && (period === 'day' || period === 'week') ? (
          <TimedGrid
            days={days}
            heading={heading}
            zone={zone}
            now={now}
            today={today}
            open={setEntry}
            select={
              canSchedule ? (instant) => openSchedule(slotDefaults(instant, zone)) : undefined
            }
            scroll={scroll}
          />
        ) : null}
      </div>
      {entry ? <RecordSheet id={entry} onClose={() => setEntry(undefined)} readOnly /> : null}
      {slot ? (
        <ScheduleDialog
          slot={slot}
          zone={zone}
          onClose={() => setSlot(undefined)}
          returnFocus={() => scheduleOpener.current?.focus({ preventScroll: true })}
          onDraft={(text) => {
            void navigate({
              to: '/chat',
              state: (previous) => ({ ...previous, calendarDraft: text }),
            });
          }}
        />
      ) : null}
    </Page>
  );
}
