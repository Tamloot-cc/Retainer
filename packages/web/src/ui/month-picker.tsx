import { useLingui } from '@lingui/react/macro';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { type KeyboardEvent, useLayoutEffect, useRef, useState } from 'react';
import { useUiFormat } from '../locales/format.js';
import { cn } from './core.js';
import { Button } from './index.js';

const DAY = 86_400_000;
const utc = (date: string) => new Date(`${date}T00:00:00Z`);
const iso = (value: number) => new Date(value).toISOString().slice(0, 10);
const step = (date: string, days: number) => iso(+utc(date) + days * DAY);
const firstOfMonth = (date: string, offset = 0) => {
  const d = utc(date);
  return iso(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + offset, 1));
};
/** The six weeks shown for the month of `date`, from Sunday. */
export function monthWeeks(date: string, firstDay = 0) {
  const first = firstOfMonth(date);
  const start = step(first, -((utc(first).getUTCDay() - firstDay + 7) % 7));
  return Array.from({ length: 6 }, (_, week) =>
    Array.from({ length: 7 }, (_, day) => step(start, week * 7 + day)),
  );
}

/**
 * A small month to pick a date from (dates are `YYYY-MM-DD`). Weeks start on
 * Sunday. Today and the dates in `shown` are marked; it has its own previous
 * and next month buttons. Arrow keys move between days, Page Up and Page Down
 * between months, and Enter picks.
 */
export function MonthPicker({
  value,
  today,
  shown,
  onPick,
}: {
  value: string;
  today: string;
  /** The first and last dates now on screen. */
  shown?: [string, string];
  onPick: (date: string) => void;
}) {
  const { t } = useLingui();
  const region = useUiFormat();
  const firstDay = region.weekStartsOn();
  const format = region.dateOnly;
  const [focused, setFocused] = useState(value);
  const month = firstOfMonth(focused);
  const grid = useRef<HTMLTableElement>(null);
  // Focus follows the day on opening and on arrow keys, not on the month buttons.
  const focusDay = useRef(true);
  useLayoutEffect(() => {
    if (!focusDay.current) return;
    focusDay.current = false;
    grid.current?.querySelector<HTMLButtonElement>(`[data-date="${focused}"]`)?.focus();
  });
  const move = (date: string) => {
    focusDay.current = true;
    setFocused(date);
  };
  const keyDown = (event: KeyboardEvent) => {
    const keys: Record<string, () => string> = {
      ArrowLeft: () =>
        step(focused, getComputedStyle(event.currentTarget).direction === 'rtl' ? 1 : -1),
      ArrowRight: () =>
        step(focused, getComputedStyle(event.currentTarget).direction === 'rtl' ? -1 : 1),
      ArrowUp: () => step(focused, -7),
      ArrowDown: () => step(focused, 7),
      Home: () => step(focused, -((utc(focused).getUTCDay() - firstDay + 7) % 7)),
      End: () => step(focused, 6 - ((utc(focused).getUTCDay() - firstDay + 7) % 7)),
      PageUp: () => shiftMonth(focused, -1),
      PageDown: () => shiftMonth(focused, 1),
    };
    const next = keys[event.key];
    if (!next) return;
    event.preventDefault();
    move(next());
  };
  const weeks = monthWeeks(month, firstDay);
  return (
    <div className="flex flex-col gap-1 p-2">
      <div className="flex items-center gap-1">
        <Button
          variant="ghost"
          size="iconSmall"
          aria-label={t`Previous month`}
          touch
          onClick={() => setFocused(shiftMonth(focused, -1))}
        >
          <ChevronLeft size={16} className="rtl:rotate-180" />
        </Button>
        <span className="flex-1 text-center text-sm font-medium" aria-live="polite">
          {format(month, { month: 'long', year: 'numeric' })}
        </span>
        <Button
          variant="ghost"
          size="iconSmall"
          aria-label={t`Next month`}
          touch
          onClick={() => setFocused(shiftMonth(focused, 1))}
        >
          <ChevronRight size={16} className="rtl:rotate-180" />
        </Button>
      </div>
      <table
        ref={grid}
        aria-label={format(month, { month: 'long', year: 'numeric' })}
        className="w-full border-collapse text-xs"
        onKeyDown={keyDown}
      >
        <thead>
          <tr>
            {weeks[0]?.map((date) => (
              <th
                key={date}
                scope="col"
                abbr={format(date, { weekday: 'long' })}
                className="h-7 font-normal text-muted-foreground"
              >
                {format(date, { weekday: 'narrow' })}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {weeks.map((week) => (
            <tr key={week[0]}>
              {week.map((date) => {
                const inShown = shown ? date >= shown[0] && date <= shown[1] : false;
                const outside = date.slice(0, 7) !== month.slice(0, 7);
                return (
                  <td key={date} className="p-0 text-center">
                    <button
                      type="button"
                      data-date={date}
                      data-shown={inShown || undefined}
                      tabIndex={date === focused ? 0 : -1}
                      aria-label={[
                        format(date, { dateStyle: 'full' }),
                        date === today && t`today`,
                        inShown && t`in view`,
                      ]
                        .filter(Boolean)
                        .join(', ')}
                      aria-current={date === today ? 'date' : undefined}
                      onClick={() => onPick(date)}
                      className={cn(
                        'mx-auto flex size-8 items-center justify-center rounded-full tabular-nums outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring',
                        outside && 'text-muted-foreground',
                        inShown && 'bg-selection text-foreground',
                        date === today &&
                          'bg-accent font-semibold text-accent-foreground hover:bg-accent',
                      )}
                    >
                      {region.number(Number(date.slice(-2)))}
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The same day `months` months away, or that month's last day. */
function shiftMonth(date: string, months: number) {
  const first = firstOfMonth(date, months);
  const last = Number(step(firstOfMonth(date, months + 1), -1).slice(-2));
  return `${first.slice(0, 8)}${String(Math.min(last, Number(date.slice(-2)))).padStart(2, '0')}`;
}
