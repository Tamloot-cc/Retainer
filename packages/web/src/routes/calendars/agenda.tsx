import { Trans, useLingui } from '@lingui/react/macro';
import { CalendarPlus } from 'lucide-react';
import { useMemo } from 'react';
import type { CalendarColor } from '../../ui/colors.js';
import { ColorDot } from '../../ui/identity.js';
import { Button, Empty } from '../../ui/index.js';
import {
  type Calendar,
  type CalendarDayData,
  dateLabel,
  type Meeting,
  meetingStart,
  meetingTime,
  meetingTimeLabel,
  meetingTitle,
  type Slot,
  slotDefaults,
} from './calendar-model.js';
import { durationLabel, type FreeGap, freeGaps } from './free-gaps.js';
import { MeetingRow } from './meeting-row.js';

type AgendaRow = { item: Meeting; gap?: undefined } | { gap: FreeGap; item?: undefined };

/** A day's meetings with its free gaps in their places among them. */
export function agendaRows(items: Meeting[], gaps: FreeGap[] = []): AgendaRow[] {
  const at = (row: AgendaRow) =>
    row.gap ? row.gap.start : row.item.allDay ? -Infinity : Date.parse(row.item.from);
  return [...items.map((item) => ({ item })), ...gaps.map((gap) => ({ gap }))].sort(
    (a, b) => at(a) - at(b),
  );
}

export function Agenda({
  days,
  zone,
  today,
  open,
  showDay,
  complete,
  colors,
  calendars,
  now,
  schedule,
}: {
  days: CalendarDayData[];
  zone: string;
  today: string;
  open: (id: string) => void;
  showDay: (day: string) => void;
  /** Availability is complete for every calendar on the page. */
  complete: boolean;
  /** Each calendar's colour, from `calendarColors`. */
  colors: Map<string, CalendarColor>;
  /** The calendars on the page, whose busy intervals decide the free gaps. */
  calendars?: Calendar[];
  now?: Date;
  /** Opens "Ask agent to schedule"; without it, free gaps have no Schedule button. */
  schedule?: (slot: Slot) => void;
}) {
  const { t, i18n } = useLingui();
  const instant = now ? +now : undefined;
  // An unknown calendar is never shown as free, so no gaps unless availability is complete.
  const gaps = useMemo(
    () =>
      complete && calendars && instant !== undefined
        ? freeGaps(
            days.map(({ date }) => date),
            calendars.flatMap(({ busy }) => busy),
            zone,
            instant,
          )
        : undefined,
    [complete, calendars, instant, days, zone],
  );
  const occupied = days.filter(({ date, items }) => items.length || gaps?.get(date)?.length);
  if (!occupied.length)
    return (
      <Empty
        quiet
        title={
          complete
            ? t`No meetings or busy blocks this week.`
            : t`No calendar items available for this week.`
        }
      />
    );
  return (
    <section
      aria-label={t`Agenda`}
      className="min-h-0 flex-1 overflow-auto overscroll-contain px-3 @sm:px-5"
    >
      {occupied.map(({ date, items }) => (
        <section key={date} className="pb-3">
          <h3
            aria-current={date === today ? 'date' : undefined}
            className="sticky top-0 z-10 border-b border-border bg-background pt-2"
          >
            <Button variant="ghost" size="small" onClick={() => showDay(date)}>
              {dateLabel(date, { weekday: 'long', month: 'short', day: 'numeric' }, i18n)}
              {date === today ? (
                <span className="text-xs text-muted-foreground">
                  <Trans>Today</Trans>
                </span>
              ) : null}
            </Button>
          </h3>
          <ul className="divide-y divide-border">
            {agendaRows(items, gaps?.get(date)).map((row) => {
              if (row.gap)
                return (
                  <FreeRow
                    key={`free:${row.gap.start}`}
                    gap={row.gap}
                    zone={zone}
                    schedule={schedule}
                  />
                );
              const item = row.item;
              const time = meetingTimeLabel(item, zone, i18n);
              const id = item.id;
              return (
                <MeetingRow
                  key={item.key}
                  time={time}
                  startsAt={item.from}
                  details={
                    <>
                      {item.objectLabel ? (
                        <span className="inline-flex items-center gap-1.5">
                          <ColorDot color={item.color} /> {item.objectLabel}
                        </span>
                      ) : null}
                      {item.calendars.map(({ id: calendarId, name }) => (
                        <span key={calendarId} className="inline-flex items-center gap-1.5">
                          {id ? <ColorDot color={colors.get(calendarId)} /> : null}
                          {name}
                        </span>
                      ))}
                      {id ? null : (
                        <span>
                          <Trans>· Only the time is shared</Trans>
                        </span>
                      )}
                    </>
                  }
                >
                  {id ? (
                    <button
                      type="button"
                      aria-label={meetingTitle(item, time, i18n)}
                      data-record-sheet-trigger={id}
                      className="max-w-full rounded-sm text-start font-semibold wrap-anywhere hover:underline focus-visible:outline-ring"
                      onClick={() => open(id)}
                    >
                      {item.label}
                    </button>
                  ) : (
                    <span className="font-medium text-muted-foreground">
                      <Trans>Busy</Trans>
                    </span>
                  )}
                </MeetingRow>
              );
            })}
          </ul>
        </section>
      ))}
    </section>
  );
}

function FreeRow({
  gap,
  zone,
  schedule,
}: {
  gap: FreeGap;
  zone: string;
  schedule?: (slot: Slot) => void;
}) {
  const { t, i18n } = useLingui();
  const from = new Date(gap.start).toISOString();
  const length = durationLabel(gap.end - gap.start, i18n);
  return (
    <MeetingRow
      time={meetingTime(from, new Date(gap.end).toISOString(), zone, i18n)}
      startsAt={from}
      details={null}
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="text-muted-foreground">
          <Trans>Free ·</Trans> {length}
        </span>
        {schedule ? (
          <button
            type="button"
            aria-label={t`Schedule at ${meetingStart(from, zone)}`}
            onClick={() => schedule(slotDefaults(gap.start, zone))}
            className="-my-1 inline-flex min-h-7 items-center gap-1 rounded-sm px-1.5 text-xs font-medium text-muted-foreground hover:bg-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:min-h-11"
          >
            <CalendarPlus size={13} aria-hidden /> <Trans>Schedule</Trans>
          </button>
        ) : null}
      </div>
    </MeetingRow>
  );
}
