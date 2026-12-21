import { useLingui } from '@lingui/react/macro';
import type { LucideIcon } from 'lucide-react';
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { uiFormat, useUiFormat } from '../locales/format.js';
import { cn } from './core.js';
import { Button } from './index.js';

// Entries: the one list style under a record's tabs. Rows divided by a line,
// never a panel per row, so a record's memory reads as one column.

export function EntryList({
  label,
  children,
  timeline,
}: {
  label: string;
  children: ReactNode;
  timeline?: boolean;
}) {
  return (
    <ul
      aria-label={label}
      className={cn(
        'flex list-none flex-col divide-y divide-border',
        timeline &&
          '[&>li:not(:last-child)]:before:absolute [&>li:not(:last-child)]:before:top-10 [&>li:not(:last-child)]:before:-bottom-3 [&>li:not(:last-child)]:before:start-3.5 [&>li:not(:last-child)]:before:w-px [&>li:not(:last-child)]:before:bg-border',
      )}
    >
      {children}
    </ul>
  );
}

/**
 * One row: an icon, a title with any badges beside it, the time at the far end,
 * then the body and a footer of who, where from and how. `actions` appear over
 * the time on hover or focus, so every row's time lines up; on a narrow screen,
 * where there is no hover, they stay beside it.
 */
export function Entry({
  icon: Icon,
  title,
  time,
  footer,
  actions,
  children,
}: {
  icon: LucideIcon;
  title?: ReactNode;
  time?: ReactNode;
  footer?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li className="group/entry relative flex gap-3 py-3">
      <EntryIcon>
        <Icon size={14} aria-hidden />
      </EntryIcon>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5 text-sm">
        {title || time || actions ? (
          <div className="flex min-h-7 min-w-0 items-start gap-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 py-0.5 [overflow-wrap:anywhere] *:min-w-0 *:max-w-full">
              {title}
            </div>
            {time ? (
              <span className="shrink-0 whitespace-nowrap py-1 text-xs tabular-nums text-muted-foreground">
                {time}
              </span>
            ) : null}
            {actions ? <EntryActions>{actions}</EntryActions> : null}
          </div>
        ) : null}
        {children}
        {footer ? (
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 [overflow-wrap:anywhere] *:min-w-0 *:max-w-full">
            {footer}
          </div>
        ) : null}
      </div>
    </li>
  );
}

/** A row's icon circle. A `timeline` list draws its connecting line to this size. */
export function EntryIcon({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <span
      className={cn(
        'flex size-7 shrink-0 items-center justify-center rounded-full border border-border bg-card text-muted-foreground',
        className,
      )}
    >
      {children}
    </span>
  );
}

function EntryActions({ children }: { children: ReactNode }) {
  return (
    <div className="flex shrink-0 items-center gap-1 transition-opacity md:pointer-events-none md:absolute md:end-0 md:top-2.5 md:bg-background md:ps-2 md:opacity-0 md:focus-within:pointer-events-auto md:focus-within:opacity-100 md:group-hover/entry:pointer-events-auto md:group-hover/entry:opacity-100">
      {children}
    </div>
  );
}

/**
 * Written text: line breaks kept, long words wrapped inside the row, and with
 * `clamp`, cut after a few lines with a way to read the rest.
 */
export function EntryText({ clamp, children }: { clamp?: 3 | 4; children: ReactNode }) {
  const { t } = useLingui();
  const text = useRef<HTMLParagraphElement>(null);
  const [open, setOpen] = useState(false),
    [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    const el = text.current;
    if (el && !open) setOverflows(el.scrollHeight > el.clientHeight + 1);
  }, [open]);
  return (
    <div className="flex min-w-0 flex-col items-start gap-0.5">
      <p
        ref={text}
        dir="auto"
        className={cn(
          'm-0 w-fit max-w-full whitespace-pre-line [overflow-wrap:anywhere]',
          !open && clamp === 3 && 'line-clamp-3',
          !open && clamp === 4 && 'line-clamp-4',
        )}
      >
        {children}
      </p>
      {clamp && (overflows || open) ? (
        <button
          type="button"
          onClick={() => setOpen(!open)}
          className="rounded-sm text-xs text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {open ? t`Show less` : t`Show more`}
        </button>
      ) : null}
    </div>
  );
}

/**
 * A moment in a row: the date and time, with the year only when it isn't this one.
 * A caller can supply a localized title for the date tooltip.
 */
export function EntryTime({
  at,
  label,
  localizedTitle,
}: {
  at: string;
  label?: string;
  localizedTitle?: (date: string) => string;
}) {
  const { i18n } = useLingui();
  const format = uiFormat(i18n.locale === 'he' ? 'he' : 'en');
  const date = new Date(at);
  const dateOptions: Intl.DateTimeFormatOptions = {
    month: 'short',
    day: 'numeric',
    ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }),
  };
  const timeOptions = { hour: 'numeric', minute: '2-digit' } as const;
  const text = format.timestamp(date, dateOptions, timeOptions);
  const full = format.timestamp(date);
  return (
    <time
      dateTime={at}
      title={localizedTitle ? localizedTitle(full) : label ? `${label} ${full}` : full}
    >
      {text}
    </time>
  );
}

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 31_536_000],
  ['month', 2_592_000],
  ['week', 604_800],
  ['day', 86_400],
  ['hour', 3_600],
  ['minute', 60],
];
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
/** "3 minutes ago", "yesterday", "last month". */
export function relativeTime(iso: string, now = Date.now()) {
  const seconds = Math.round((new Date(iso).getTime() - now) / 1000);
  for (const [unit, size] of UNITS)
    if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
  return 'just now';
}
/** A moment as relative time ("2 hours ago"), with the full date and time on hover. */
export function RelativeTime({ at }: { at: string }) {
  const format = useUiFormat();
  const { t } = useLingui();
  const seconds = Math.round((new Date(at).getTime() - Date.now()) / 1000);
  const unit = UNITS.find(([, size]) => Math.abs(seconds) >= size);
  const label = unit
    ? format.relative(Math.round(seconds / unit[1]), unit[0], { numeric: 'auto' })
    : t`just now`;
  return (
    <time dateTime={at} title={format.timestamp(new Date(at))}>
      {label}
    </time>
  );
}

/** A day's heading in a list that runs by day. */
export function EntryDay({ children }: { children: ReactNode }) {
  return <h4 className="pt-2 text-xs font-medium text-muted-foreground">{children}</h4>;
}

/** A quote from a source, set apart from what is said about it. */
export function EntryQuote({ children }: { children: ReactNode }) {
  return (
    <blockquote className="m-0 border-s-2 border-accent/30 ps-2.5 text-sm text-muted-foreground [overflow-wrap:anywhere]">
      {children}
    </blockquote>
  );
}

/** Placeholder rows while a tab's first page loads, the shape of what will come. */
export function EntryLoading({ label }: { label: string }) {
  return (
    <div role="status" className="flex flex-col divide-y divide-border">
      <span className="sr-only">{label}</span>
      {[0, 1, 2].map((row) => (
        <div key={row} aria-hidden className="flex motion-safe:animate-pulse gap-3 py-3">
          <span className="h-7 w-7 shrink-0 rounded-full bg-muted" />
          <div className="flex min-w-0 flex-1 flex-col gap-2 pt-1">
            <span className="h-3.5 w-2/5 rounded-sm bg-muted" />
            <span className="h-3.5 w-4/5 rounded-sm bg-muted" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** The next page of a tab's list, added to what is shown. */
export function LoadMore({
  loading,
  onClick,
  children,
}: {
  loading: boolean;
  onClick: () => void;
  children?: ReactNode;
}) {
  const { t } = useLingui();
  return (
    <div className="flex justify-center pt-2">
      <Button size="small" variant="ghost" disabled={loading} onClick={onClick}>
        {loading ? t`Loading…` : (children ?? t`Load more`)}
      </Button>
    </div>
  );
}
