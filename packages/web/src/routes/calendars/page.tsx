import { msg, t as translate } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { GOOGLE_CALENDAR_REGISTRATION_ID, isIanaTimeZone } from '@retainer/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import {
  CalendarClock,
  CalendarDays,
  CalendarPlus,
  CalendarRange,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Clock,
  Eye,
  EyeOff,
  List,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { account as accountApi } from '../../api/account.js';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { isolate } from '../../locales/format.js';
import { CalendarHeader } from '../../ui/calendar.js';
import { type CalendarColor, objectColor } from '../../ui/colors.js';
import { ColorDot } from '../../ui/identity.js';
import { Button, Inset, Loading, Notice, Page, Truncate } from '../../ui/index.js';
import { isPageKey, usePageKeys } from '../../ui/keyboard.js';
import { Menu, MenuAction, MenuChoice, MenuChoices, MenuSeparator } from '../../ui/menu.js';
import { PHONE_QUERY, usePhoneLayout } from '../../ui/phone-layout.js';
import { usePageShortcuts } from '../../ui/shortcut-page.js';
import { RecordSheet } from '../records/record-view.js';
import { englishI18n } from '../records/words.js';
import { QueryError } from '../state.js';
import { Agenda } from './agenda.js';
import { TimedGrid } from './calendar-grid.js';
import {
  availabilityWarnings,
  blockingLabel,
  browserZone,
  type Calendar,
  type CalendarPeriod,
  calendarColors,
  calendarDays,
  calendarItems,
  calendarQuery,
  civil,
  dateLabel,
  dateRangeLabel,
  moveDate,
  type Slot,
  visibleDates,
} from './calendar-model.js';
import { calendarLayer, objectLayer, useHiddenLayers } from './layers.js';
import { PhoneLayout } from './meeting-card.js';
import { MonthView } from './month.js';
import { ScheduleDialog } from './schedule-dialog.js';

const connectText = msg`Connect Google Calendar to see your meetings here`;
const reconnectText = msg`Google Calendar stopped syncing. Reconnect it to see your meetings here`;
const periods = [
  { id: 'day', label: msg`Day`, key: 'D', icon: CalendarClock },
  { id: 'week', label: msg`Week`, key: 'W', icon: CalendarRange },
  { id: 'month', label: msg`Month`, key: 'M', icon: CalendarDays },
  { id: 'agenda', label: msg`Agenda`, key: undefined, icon: List },
] as const;
const navigationKeys = { previous: 'K', today: 'T', next: 'J' };
const rangeLabel = { month: 'month', week: 'week', day: 'day', agenda: 'week' } as const;

function syncLabel(item: Calendar, member: string | undefined, zone: string, i18n = englishI18n()) {
  if (item.needsReconnect)
    return item.owner === member
      ? translate(i18n)`Not syncing: reconnect your calendar`
      : translate(i18n)`Not syncing`;
  if (item.freshness === 'not_ready')
    return item.owner === member
      ? translate(i18n)`Syncing your calendar`
      : translate(i18n)`Calendar not ready`;
  const last = item.syncedAt
    ? new Date(item.syncedAt).toLocaleString(undefined, { timeZone: zone })
    : null;
  if (item.freshness === 'stale')
    return last
      ? translate(i18n)`Last synced ${last} · Calendar needs to sync`
      : translate(i18n)`Calendar needs to sync`;
  return last ? translate(i18n)`Last synced ${last}` : translate(i18n)`Current`;
}

const emptyCalendars: Calendar[] = [];

type CalendarPosition = { date: string; period: CalendarPeriod; zone: string };

export function CalendarsPage() {
  const { t, i18n } = useLingui();
  const { session, schema, accounts, staff } = useWorkspace();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const search = useSearch({ strict: false }) as Partial<CalendarPosition>;
  const [defaultPeriod] = useState<CalendarPeriod>(() =>
    window.matchMedia?.(PHONE_QUERY).matches ? 'agenda' : 'week',
  );
  const period = search.period ?? defaultPeriod;
  const zone = search.zone ?? browserZone;
  const [openedAt] = useState(() => new Date());
  const selected = search.date ?? civil(openedAt, zone);
  // Resolve every action against the pending route as well as the rendered one.
  // A quick M then J should move a month even if React has not rendered Month yet.
  const move = (update: (current: CalendarPosition) => CalendarPosition) =>
    void navigate({
      to: '/calendar',
      search: (current: Partial<CalendarPosition>) => {
        const currentZone = current.zone ?? browserZone;
        const next = update({
          date: current.date ?? civil(openedAt, currentZone),
          period: current.period ?? defaultPeriod,
          zone: currentZone,
        });
        return { ...next, zone: next.zone === browserZone ? undefined : next.zone };
      },
      replace: true,
      resetScroll: false,
    });
  const setPeriod = (period: CalendarPeriod) => move((current) => ({ ...current, period }));
  const setSelected = (date: string) => move((current) => ({ ...current, date }));
  const [now, setNow] = useState(() => new Date());
  const [teammates, setTeammates] = useState<string[]>([]);
  const [entry, setEntry] = useState<{ id: string; readOnly: boolean }>();
  const [slot, setSlot] = useState<Slot>();
  const scheduleOpener = useRef<HTMLElement | null>(null);
  const scroll = useRef<number | undefined>(undefined);
  const phone = usePhoneLayout();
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
  const signedInMember = accounts && !staff ? member : undefined;
  const { hidden, toggle } = useHiddenLayers(session);
  const team = useQuery({
    queryKey: [workspace, 'calendar-members'],
    queryFn: () => accountApi.members(workspace),
    enabled: !!member && session.person,
  });
  const dates = useMemo(() => visibleDates(selected, period), [selected, period]);
  const first = dates[0] as string;
  const last = dates.at(-1) as string;
  const query = useMemo(
    () => calendarQuery(workspace, dates, zone, members, true),
    [workspace, dates, zone, members],
  );
  const calendar = useQuery(query);
  useEffect(() => {
    if ((period !== 'week' && period !== 'agenda') || calendar.isError || !calendar.data) return;
    const neighbors = [-1, 1].map((direction) => {
      const day = moveDate(selected, period, direction);
      return calendarQuery(workspace, visibleDates(day, period), zone, members, true);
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
  const own = member ? calendars.filter((item) => item.owner === member) : [];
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
  const calendarObjects = schema.objects.filter((object) => object.calendar);
  // Ignore remembered layers that are no longer on this page.
  const anyHidden =
    calendars.some((item) => hidden.has(calendarLayer(item.id))) ||
    calendarObjects.some((object) => hidden.has(objectLayer(object.nameSingular)));
  const items = useMemo(
    () =>
      calendarItems(calendars, member, i18n, calendar.data?.objectItems, calendar.data?.members, {
        hidden,
        selectedMembers: signedInMember ? members : undefined,
      }),
    [
      calendars,
      member,
      i18n.locale,
      i18n,
      calendar.data?.objectItems,
      calendar.data?.members,
      hidden,
      signedInMember,
      members,
    ],
  );
  const colors = useMemo(() => calendarColors(calendars, member), [calendars, member]);
  const openEntry = (id: string) =>
    setEntry({
      id,
      readOnly: !calendar.data?.objectItems?.some((item) => item.id === id),
    });
  const showDay = (date: string) => move((current) => ({ ...current, date, period: 'day' }));
  const days = useMemo(() => calendarDays(dates, zone, items), [dates, zone, items]);
  const others = team.data?.members.filter((item) => item.userId !== member) ?? [];
  const addable = others.filter((item) => !teammates.includes(item.userId));
  const today = civil(now, zone);
  const heading =
    period === 'month'
      ? dateLabel(selected, { month: 'long', year: 'numeric' }, i18n)
      : period === 'day'
        ? dateLabel(selected, { month: 'long', day: 'numeric', year: 'numeric' }, i18n)
        : dateRangeLabel(first, last, { month: 'short', day: 'numeric', year: 'numeric' }, i18n);
  const canSchedule = session.agentAvailable === true && canMutate(session);
  const openSchedule = (draft: Slot, trigger?: HTMLElement) => {
    scheduleOpener.current =
      trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setSlot(draft);
  };
  const availability = calendar.data?.availability ?? [];
  const busy = useMemo(
    () => calendar.data?.availability.flatMap((item) => item.busy),
    [calendar.data?.availability],
  );
  const openObject = calendar.data?.objectItems?.find((item) => item.id === entry?.id);
  const blocking = openObject
    ? blockingLabel(openObject, calendar.data?.members ?? {}, i18n)
    : undefined;
  const complete =
    availability.length > 0 && availability.every((item) => item.coverage === 'complete');
  const coverageLabel = availabilityWarnings(availability, signedInMember)
    .map(({ id, reason }) => {
      const name =
        id === member
          ? t`My calendar`
          : (others.find((item) => item.userId === id)?.name ??
            calendars.find((item) => item.id === id)?.name ??
            t`Calendar`);
      const message = {
        missing: t`unavailable`,
        not_ready: t`syncing`,
        stale: t`out of date`,
        outside_window: t`outside its synced dates`,
      }[reason];
      return t`${isolate(name)} (${message})`;
    })
    .join(', ');

  const periodLabel = i18n._(periods.find(({ id }) => id === period)?.label ?? msg`Week`);
  const step = (direction: number) =>
    move((current) => ({
      ...current,
      date: moveDate(current.date, current.period, direction),
    }));
  const previous = () => step(-1);
  const next = () => step(1);
  const goToday = () => move((current) => ({ ...current, date: civil(new Date(), current.zone) }));
  const navigation = [
    { label: t`Today`, key: navigationKeys.today, action: goToday, icon: Clock },
    {
      label:
        period === 'month'
          ? t`Previous month`
          : period === 'day'
            ? t`Previous day`
            : t`Previous week`,
      key: navigationKeys.previous,
      action: previous,
      icon: ChevronLeft,
    },
    {
      label: period === 'month' ? t`Next month` : period === 'day' ? t`Next day` : t`Next week`,
      key: navigationKeys.next,
      action: next,
      icon: ChevronRight,
    },
  ];
  usePageShortcuts({
    label: t`Calendar`,
    entries: [
      ...periods.flatMap((p) => (p.key ? [[t`${i18n._(p.label)} view`, p.key] as const] : [])),
      ...navigation.map(({ label, key }) => [label, key] as const),
    ],
  });
  function calendarKey(event: KeyboardEvent) {
    if (!isPageKey(event) || event.repeat) return false;
    const pressed = event.key.toUpperCase();
    const action = navigation.find(({ key }) => key === pressed);
    const view = periods.find(({ key }) => key === pressed);
    if (action) action.action();
    else if (view) setPeriod(view.id);
    else return false;
    return true;
  }
  usePageKeys((event) => {
    if (calendarKey(event)) event.preventDefault();
  });

  return (
    <Page
      title={t`Calendar`}
      layout="fill"
      actions={
        canSchedule ? (
          <Button
            variant="outline"
            size="small"
            touch
            onClick={(event) =>
              openSchedule(
                { start: `${selected}T09:00`, end: `${selected}T09:30` },
                event.currentTarget,
              )
            }
          >
            <CalendarPlus size={14} /> <Trans>Schedule with agent</Trans>
          </Button>
        ) : null
      }
    >
      <PhoneLayout.Provider value={phone}>
        <div className="@container flex min-h-0 min-w-0 flex-1 flex-col">
          <CalendarHeader
            title={heading}
            period={rangeLabel[period]}
            picker={{ value: selected, today, shown: [first, last], onPick: setSelected }}
            onPrevious={previous}
            onNext={next}
            onToday={goToday}
            shortcuts={navigationKeys}
          >
            <Menu
              label={t`Calendar view`}
              align="end"
              onKeyDown={(event) => calendarKey(event.nativeEvent)}
              trigger={
                <Button
                  size="small"
                  touch
                  className="w-24"
                  aria-label={t`Calendar view: ${periodLabel}`}
                >
                  {periodLabel}
                  <ChevronDown size={14} aria-hidden />
                </Button>
              }
            >
              <MenuChoices
                value={period}
                onChange={(value) => {
                  const choice = periods.find(({ id }) => id === value);
                  if (choice) setPeriod(choice.id);
                }}
              >
                {periods.map(({ id, label, key, icon: Icon }) => (
                  <MenuChoice
                    key={id}
                    value={id}
                    shortcut={key}
                    icon={<Icon size={15} aria-hidden className="text-muted-foreground" />}
                  >
                    {i18n._(label)}
                  </MenuChoice>
                ))}
              </MenuChoices>
              <MenuSeparator />
              {navigation.map(({ label, key, action, icon: Icon }) => (
                <MenuAction key={key} onSelect={action} shortcut={key}>
                  <Icon
                    size={15}
                    aria-hidden
                    className={
                      key === navigationKeys.today
                        ? 'text-muted-foreground'
                        : 'text-muted-foreground rtl:rotate-180'
                    }
                  />
                  {label}
                </MenuAction>
              ))}
            </Menu>
          </CalendarHeader>
          <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border px-3 py-2 text-xs md:px-5">
            {!own.length ? (
              <span className="font-semibold">
                <Trans>My calendar</Trans>
              </span>
            ) : null}
            {teammates.map((id) => {
              const name = others.find((item) => item.userId === id)?.name ?? t`Teammate`;
              const teammateCalendar = calendars.find((item) => item.owner === id);
              return (
                <Button
                  key={id}
                  variant="outline"
                  size="small"
                  onClick={() => setTeammates((list) => list.filter((item) => item !== id))}
                  aria-label={t`Remove ${name} calendar`}
                  tooltip={t`Remove ${name} calendar`}
                  touch
                  className="min-w-0 max-w-full"
                >
                  {teammateCalendar ? <ColorDot color={colors.get(teammateCalendar.id)} /> : null}
                  <Truncate>{name}</Truncate>
                  <X size={12} aria-hidden />
                </Button>
              );
            })}
            {addable.length ? (
              <select
                aria-label={t`Add teammate calendar`}
                value=""
                className="max-w-full rounded border border-border bg-card p-1 pointer-coarse:min-h-11"
                onChange={(event) => {
                  const id = event.currentTarget.value;
                  if (id) setTeammates((list) => [...list, id]);
                }}
              >
                <option value="">
                  <Trans>Add teammate</Trans>
                </option>
                {addable.map((item) => (
                  <option key={item.userId} value={item.userId} disabled={members.length >= 20}>
                    {item.name}
                  </option>
                ))}
              </select>
            ) : null}
            {zones.length > 1 ? (
              <select
                aria-label={t`Calendar time zone`}
                value={zone}
                className="max-w-full rounded border border-border bg-card p-1 pointer-coarse:min-h-11"
                onChange={(event) => {
                  const next = event.currentTarget.value;
                  move((current) => ({
                    ...current,
                    date:
                      current.date === civil(now, current.zone) ? civil(now, next) : current.date,
                    zone: next,
                  }));
                }}
              >
                {zones.map((item) => (
                  <option key={item}>{item}</option>
                ))}
              </select>
            ) : (
              <span className="text-muted-foreground">{zone}</span>
            )}
          </div>
          {calendars.length ? (
            <ul
              // biome-ignore lint/a11y/noRedundantRoles: Safari drops list semantics on flex lists.
              role="list"
              aria-label={t`Calendar sync status`}
              className="flex max-h-[18dvh] shrink-0 flex-wrap gap-x-4 gap-y-1 overflow-auto border-b border-border px-3 py-2 text-xs text-muted-foreground md:px-5"
            >
              {calendars.map((item) => (
                <li
                  key={item.id}
                  className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5"
                >
                  <LayerToggle
                    label={own.length === 1 && own[0]?.id === item.id ? t`My calendar` : item.name}
                    color={colors.get(item.id)}
                    shown={!hidden.has(calendarLayer(item.id))}
                    toggle={() => toggle(calendarLayer(item.id))}
                  />
                  {item.freshness === 'fresh' ? (
                    <Check size={12} aria-hidden />
                  ) : (
                    <CircleAlert size={12} aria-hidden />
                  )}
                  {syncLabel(item, member, zone, i18n)}
                </li>
              ))}
            </ul>
          ) : null}
          {calendarObjects.length ? (
            <ul
              // biome-ignore lint/a11y/noRedundantRoles: Safari drops list semantics on flex lists.
              role="list"
              aria-label={t`Objects on calendar`}
              className="flex max-h-[18dvh] shrink-0 flex-wrap gap-1.5 overflow-auto border-b border-border px-3 py-2 text-xs md:px-5"
            >
              {calendarObjects.map((object) => (
                <li key={object.nameSingular} className="min-w-0 max-w-full">
                  <LayerToggle
                    label={object.labelPlural}
                    color={objectColor(object.nameSingular)}
                    shown={!hidden.has(objectLayer(object.nameSingular))}
                    toggle={() => toggle(objectLayer(object.nameSingular))}
                  />
                </li>
              ))}
            </ul>
          ) : null}
          {anyHidden ? (
            <p className="shrink-0 border-b border-border px-3 py-2 text-xs text-muted-foreground md:px-5">
              <Trans>Hidden layers still count toward availability.</Trans>
            </p>
          ) : null}
          {calendar.isError ? (
            <Inset>
              <QueryError
                error={calendar.error}
                title={
                  calendar.data ? t`Couldn’t refresh the calendar` : t`Couldn’t load the calendar`
                }
                stale={
                  calendar.data ? t`Showing the last loaded events and availability.` : undefined
                }
                retry={() => void calendar.refetch()}
                retrying={calendar.isFetching}
              />
            </Inset>
          ) : null}
          {calendar.isPending ? (
            <Inset>
              <Loading>
                <Trans>Loading calendar…</Trans>
              </Loading>
            </Inset>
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
                    {i18n._(ownNeedsReconnect ? reconnectText : connectText)}
                  </Link>
                ) : (
                  <Link to="/extensions">{i18n._(connectText)}</Link>
                )}
              </Notice>
            </div>
          ) : null}
          {coverageLabel ? (
            <p
              role="status"
              className="shrink-0 border-b border-border px-3 py-2 text-xs text-muted-foreground md:px-5"
            >
              {t`Availability incomplete for ${coverageLabel}.`}
            </p>
          ) : null}
          {calendar.data && period === 'agenda' ? (
            <Agenda
              days={days}
              zone={zone}
              today={today}
              open={openEntry}
              complete={complete}
              colors={colors}
              showDay={showDay}
              busy={busy}
              now={now}
              schedule={canSchedule ? openSchedule : undefined}
            />
          ) : null}
          {calendar.data && period === 'month' ? (
            <MonthView
              label={heading}
              days={days}
              month={selected.slice(0, 7)}
              today={today}
              zone={zone}
              open={openEntry}
              showDay={showDay}
            />
          ) : null}
          {calendar.data && (period === 'day' || period === 'week') ? (
            <TimedGrid
              days={days}
              heading={heading}
              zone={zone}
              now={now}
              today={today}
              open={openEntry}
              schedule={canSchedule ? openSchedule : undefined}
              showDay={showDay}
              scroll={scroll}
            />
          ) : null}
        </div>
      </PhoneLayout.Provider>
      {entry ? (
        <RecordSheet
          id={entry.id}
          onClose={() => setEntry(undefined)}
          readOnly={entry.readOnly}
          calendarBlocking={blocking}
        />
      ) : null}
      {slot ? (
        <ScheduleDialog
          slot={slot}
          zone={zone}
          onClose={() => setSlot(undefined)}
          returnFocus={() => scheduleOpener.current?.focus({ preventScroll: true })}
          onDraft={(text) => {
            void navigate({
              to: '/chat',
              state: (previous) => ({
                ...previous,
                calendarDraft: text,
                calendarDraftId: crypto.randomUUID(),
              }),
            });
          }}
        />
      ) : null}
    </Page>
  );
}

function LayerToggle({
  label,
  color,
  shown,
  toggle,
}: {
  label: string;
  color?: CalendarColor;
  shown: boolean;
  toggle: () => void;
}) {
  const Visibility = shown ? Eye : EyeOff;
  return (
    <Button
      size="small"
      touch
      aria-pressed={shown}
      onClick={toggle}
      className={`min-w-0 max-w-full ${shown ? 'text-foreground' : 'text-muted-foreground'}`}
    >
      <ColorDot color={color} />
      <Truncate>{label}</Truncate>
      <Visibility size={14} aria-hidden className="shrink-0" />
    </Button>
  );
}
