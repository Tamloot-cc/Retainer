import type { ReactNode } from 'react';

export function MeetingRow({
  time,
  startsAt,
  children,
  details,
}: {
  time: string;
  startsAt: string;
  children: ReactNode;
  details: ReactNode;
}) {
  return (
    <li className="grid grid-cols-[minmax(6.5rem,0.32fr)_minmax(0,1fr)] items-start gap-x-3 px-1 py-2.5 text-sm @sm:gap-x-5">
      <time
        dateTime={startsAt}
        className="pt-0.5 text-xs leading-5 text-muted-foreground tabular-nums"
      >
        {time}
      </time>
      <div className="min-w-0 space-y-0.5">
        {children}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          {details}
        </div>
      </div>
    </li>
  );
}
