import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useWorkspace } from '../../api/client.js';
import { Button, Loading, Muted, Notice, RecordLink } from '../../ui/index.js';
import {
  browserZone,
  calendarDays,
  calendarItems,
  calendarQuery,
  civil,
  dateLabel,
  dayBounds,
  type Meeting,
  meetingTimeLabel,
} from '../calendars/calendar-model.js';
import { MeetingRow } from '../calendars/meeting-row.js';
import { QueryError } from '../state.js';

/** Entries visible on today's calendar that have not ended, including all-day entries. */
export function upcomingToday(items: Meeting[], date: string, now: Date, zone: string) {
  return (calendarDays([date], zone, items)[0]?.items ?? [])
    .filter(
      (item) =>
        item.allDay ||
        Date.parse(item.to) > +now ||
        (+now === Date.parse(item.from) && +now === Date.parse(item.to)),
    )
    .slice(0, 5);
}

export function TodayPreview() {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const [now, setNow] = useState(() => new Date());
  const zone = browserZone;
  const date = civil(now, zone);
  useEffect(() => {
    const update = () => setNow(new Date());
    const timer = window.setTimeout(
      update,
      Math.max(0, Math.min(60_000, dayBounds(date, zone).end - +now)),
    );
    document.addEventListener('visibilitychange', update);
    window.addEventListener('focus', update);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('focus', update);
    };
  }, [date, now]);
  const member = session.actor.type === 'user' ? session.actor.id : undefined;
  const calendar = useQuery(
    calendarQuery(session.workspace.id, [date], zone, member ? [member] : []),
  );
  const calendars = calendar.data?.calendars ?? [];
  const connected = calendars.some(
    (item) => item.owner === member && item.connected && !item.needsReconnect,
  );
  const needsReconnect = calendars.some((item) => item.needsReconnect);
  const stale = calendars.some((item) => item.freshness !== 'fresh' || item.needsReconnect);
  const incomplete = calendar.data?.availability.some((item) => item.coverage === 'unknown');
  const upcoming = upcomingToday(calendarItems(calendars, member), date, now, zone);
  return (
    <section aria-labelledby="today-heading" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 id="today-heading" className="text-lg font-semibold">
            <Trans>Today</Trans>
          </h2>
          <Muted>
            {dateLabel(date, { weekday: 'long', month: 'short', day: 'numeric' }, i18n)}
          </Muted>
        </div>
        <Button asChild touch>
          <Link to="/calendar" search={{ period: 'day', date }}>
            <Trans>Open calendar</Trans>
          </Link>
        </Button>
      </div>
      {calendar.error && (
        <QueryError
          error={calendar.error}
          title={t`Couldn't load today's calendar`}
          stale={calendar.data ? t`Showing the last loaded calendar entries.` : undefined}
          retry={() => void calendar.refetch()}
          retrying={calendar.isFetching}
        />
      )}
      {calendar.isPending && (
        <Loading>
          <Trans>Loading today's calendar…</Trans>
        </Loading>
      )}
      {calendar.data && !connected && (
        <Notice warning={needsReconnect}>
          {needsReconnect
            ? t`Your calendar stopped syncing. Reconnect it to see upcoming meetings.`
            : t`Your calendar is not connected. Open Calendar to connect it.`}{' '}
          <Link to="/calendar" search={{ period: 'day', date }}>
            <Trans>Check calendar connection</Trans>
          </Link>
        </Notice>
      )}
      {calendar.data && connected && (stale || incomplete) && (
        <Notice warning>
          <Trans>
            Today's schedule may be incomplete or out of date. Open Calendar to check sync status.
          </Trans>
        </Notice>
      )}
      {upcoming.length ? (
        <ul className="divide-y divide-border" aria-label={t`Upcoming calendar entries`}>
          {upcoming.map((item) => (
            <MeetingRow
              key={item.key}
              time={meetingTimeLabel(item, zone)}
              startsAt={item.from}
              details={item.calendars.map(({ id, name }) => <bdi key={id}>{name}</bdi>)}
            >
              {item.id ? (
                <RecordLink id={item.id} wrap>
                  <bdi>{item.label}</bdi>
                </RecordLink>
              ) : (
                t`Busy`
              )}
            </MeetingRow>
          ))}
        </ul>
      ) : calendar.isSuccess && connected && !stale && !incomplete ? (
        <Muted>
          <Trans>Nothing else on the calendar today</Trans>
        </Muted>
      ) : null}
    </section>
  );
}
