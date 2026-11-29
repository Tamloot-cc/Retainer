// Adapted from the Fumadocs changelog registry component. See changelog.LICENSE.
import type { ReactNode } from 'react';

export type ChangelogTimelineEntry = { id: string; title: string; date: Date; body: ReactNode };

// Entry dates are calendar days, stored as UTC midnight for the timeline.
const monthFormat = new Intl.DateTimeFormat('en-US', {
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});
const dayFormat = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  timeZone: 'UTC',
});

export function ChangelogTimeline({ entries }: { entries: ChangelogTimelineEntry[] }) {
  const sorted = entries.toSorted((a, b) => b.date.getTime() - a.date.getTime());
  const months = Map.groupBy(sorted, (entry) => monthFormat.format(entry.date));

  return (
    <div className="flex flex-col gap-8">
      {Array.from(months, ([month, items]) => (
        <section key={month}>
          <h2 className="sticky top-14 z-1 bg-fd-background/80 py-4 text-sm font-medium text-fd-muted-foreground backdrop-blur-sm">
            {month}
          </h2>
          <ol className="ms-3 border-s ps-6">
            {items.map((entry) => (
              <li key={entry.id} id={entry.id} className="scroll-mt-28 pb-10 last:pb-0">
                <time
                  dateTime={entry.date.toISOString().slice(0, 10)}
                  className="relative mb-2 inline-block text-xs font-medium text-fd-primary tabular-nums"
                >
                  <span className="absolute -start-6 top-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-fd-primary rtl:translate-x-1/2" />
                  {dayFormat.format(entry.date)}
                </time>
                <h3 className="mb-4 text-xl font-semibold">{entry.title}</h3>
                <div className="prose">{entry.body}</div>
              </li>
            ))}
          </ol>
        </section>
      ))}
    </div>
  );
}
