import type { CalendarColor } from '../../ui/colors.js';
import { ColorDot } from '../../ui/identity.js';
import { Button, Empty } from '../../ui/index.js';
import {
  type CalendarDayData,
  dateLabel,
  meetingTimeLabel,
  meetingTitle,
} from './calendar-model.js';
import { MeetingRow } from './meeting-row.js';

export function Agenda({
  days,
  zone,
  today,
  open,
  showDay,
  complete,
  colors,
}: {
  days: CalendarDayData[];
  zone: string;
  today: string;
  open: (id: string) => void;
  showDay: (day: string) => void;
  complete: boolean;
  /** Each calendar's colour, from `calendarColors`. */
  colors: Map<string, CalendarColor>;
}) {
  const occupied = days.filter(({ items }) => items.length);
  if (!occupied.length)
    return (
      <Empty
        quiet
        title={
          complete
            ? 'No meetings or busy blocks this week.'
            : 'No calendar items available for this week.'
        }
      />
    );
  return (
    <section
      aria-label="Agenda"
      className="min-h-0 flex-1 overflow-auto overscroll-contain px-3 @sm:px-5"
    >
      {occupied.map(({ date, items }) => (
        <section key={date} className="pb-3">
          <h3
            aria-current={date === today ? 'date' : undefined}
            className="sticky top-0 z-10 border-b border-border bg-background pt-2"
          >
            <Button variant="ghost" size="small" onClick={() => showDay(date)}>
              {dateLabel(date, { weekday: 'long', month: 'short', day: 'numeric' })}
              {date === today ? <span className="text-xs text-muted-foreground">Today</span> : null}
            </Button>
          </h3>
          <ul className="divide-y divide-border">
            {items.map((item) => {
              const time = meetingTimeLabel(item, zone);
              const id = item.id;
              return (
                <MeetingRow
                  key={item.key}
                  time={time}
                  startsAt={item.from}
                  details={
                    <>
                      {item.calendars.map(({ id: calendarId, name }) => (
                        <span key={calendarId} className="inline-flex items-center gap-1.5">
                          {id ? <ColorDot color={colors.get(calendarId)} /> : null}
                          {name}
                        </span>
                      ))}
                      {id ? null : <span>· Only the time is shared</span>}
                    </>
                  }
                >
                  {id ? (
                    <button
                      type="button"
                      aria-label={meetingTitle(item, time)}
                      data-record-sheet-trigger={id}
                      className="max-w-full rounded-sm text-start font-semibold wrap-anywhere hover:underline focus-visible:outline-ring"
                      onClick={() => open(id)}
                    >
                      {item.label}
                    </button>
                  ) : (
                    <span className="font-medium text-muted-foreground">Busy</span>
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
