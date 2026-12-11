import { CalendarDay, MonthGrid, MoreEntries } from '../../ui/calendar.js';
import { type DayRowLayout, hiddenOn, layoutDayRow } from './all-day.js';
import { DayBar, dayItems, MeetingCard } from './calendar-grid.js';
import { type CalendarDayData, dateLabel, isDayItem, type Meeting } from './calendar-model.js';

/** A Month week shows up to this many lanes of bars. */
const MONTH_LANES = 3;
/** Rows a day holds before "N more": bars, then timed meetings. */
const MONTH_ROWS = 4;
/** A row's height and the gap under it, matching `CalendarDay`'s `gap-0.5`. */
const ROW_REM = 1.25;
const GAP_REM = 0.125;
/** Where the first row starts under the day number. */
const FIRST_ROW_REM = 2;
/** A week's shortest height: the day number, four rows and the cell's padding. */
const WEEK_REM = FIRST_ROW_REM + MONTH_ROWS * (ROW_REM + GAP_REM) + 0.25;

/**
 * What one Month day shows under its week's bars: the timed meetings that fit,
 * and everything hidden (bars below the last lane, then timed rows that don't
 * fit) for its "N more".
 */
export function monthDayRows(row: DayRowLayout, column: number, items: Meeting[]) {
  const lanes = Math.min(row.lanes, MONTH_LANES);
  const timed = items.filter((item) => !isDayItem(item));
  const below = hiddenOn(row, column, lanes).map(({ item }) => item);
  const fits = !below.length && lanes + timed.length <= MONTH_ROWS;
  const visible = fits ? timed : timed.slice(0, Math.max(0, MONTH_ROWS - 1 - lanes));
  return { lanes, visible, hidden: [...below, ...timed.slice(visible.length)] };
}

/**
 * The Calendar page's Month view: each week draws its all-day and long items
 * as continuous bars, then each day lists its timed meetings as rows.
 */
export function MonthView({
  label,
  days,
  month,
  today,
  zone,
  open,
  showDay,
}: {
  label: string;
  days: CalendarDayData[];
  /** The month shown, as `YYYY-MM`; other days are dimmed. */
  month: string;
  today: string;
  zone: string;
  open: (id: string) => void;
  showDay: (date: string) => void;
}) {
  const weeks: CalendarDayData[][] = [];
  for (let index = 0; index < days.length; index += 7) weeks.push(days.slice(index, index + 7));
  return (
    <MonthGrid
      label={label}
      weekdays={days.slice(0, 7).map(({ date }) => dateLabel(date, { weekday: 'short' }))}
      minWeek={`${WEEK_REM}rem`}
    >
      {weeks.map((week) => (
        <MonthWeek
          key={week[0]?.date}
          week={week}
          month={month}
          today={today}
          zone={zone}
          open={open}
          showDay={showDay}
        />
      ))}
    </MonthGrid>
  );
}

function MonthWeek({
  week,
  month,
  today,
  zone,
  open,
  showDay,
}: {
  week: CalendarDayData[];
  month: string;
  today: string;
  zone: string;
  open: (id: string) => void;
  showDay: (date: string) => void;
}) {
  const row = layoutDayRow(
    week.map(({ date }) => date),
    dayItems(week),
    zone,
  );
  const lanes = Math.min(row.lanes, MONTH_LANES);
  return (
    <div className="relative col-span-full grid grid-cols-subgrid">
      {week.map(({ date, items }, column) => {
        const { visible, hidden } = monthDayRows(row, column, items);
        const label = dateLabel(date, { dateStyle: 'full' });
        return (
          <CalendarDay
            key={date}
            id={date}
            label={label}
            day={Number(date.slice(-2))}
            outside={date.slice(0, 7) !== month}
            today={date === today}
            locked
            openDay={() => showDay(date)}
            more={
              hidden.length ? (
                <MoreEntries
                  title={label}
                  count={hidden.length}
                  hiddenRecordIds={hidden.flatMap(({ id }) => (id ? [id] : []))}
                >
                  {items.map((item) => (
                    <MeetingCard
                      key={item.key}
                      item={item}
                      zone={zone}
                      open={open}
                      variant="panel"
                      inPanel
                    />
                  ))}
                </MoreEntries>
              ) : undefined
            }
          >
            {lanes ? (
              <div
                aria-hidden
                className="shrink-0"
                style={{ height: `${lanes * ROW_REM + (lanes - 1) * GAP_REM}rem` }}
              />
            ) : null}
            {visible.map((item) => (
              <MeetingCard key={item.key} item={item} zone={zone} open={open} variant="row" />
            ))}
          </CalendarDay>
        );
      })}
      {lanes ? (
        <section
          aria-label={`All-day events, week of ${dateLabel(week[0]?.date ?? '', { month: 'long', day: 'numeric' })}`}
          className="pointer-events-none absolute inset-x-0 grid grid-cols-7"
          style={{
            top: `${FIRST_ROW_REM}rem`,
            gridAutoRows: `${ROW_REM}rem`,
            rowGap: `${GAP_REM}rem`,
          }}
        >
          {row.segments.map((segment) =>
            segment.lane < lanes ? (
              <DayBar
                key={segment.item.key}
                segment={segment}
                zone={zone}
                open={open}
                style={{
                  gridColumn: `${segment.start + 1} / span ${segment.span}`,
                  gridRow: segment.lane + 1,
                  pointerEvents: 'auto',
                }}
              />
            ) : null,
          )}
        </section>
      ) : null}
    </div>
  );
}
