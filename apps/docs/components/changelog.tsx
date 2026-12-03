// Adapted from the Fumadocs changelog registry component. See changelog.LICENSE.
import type { ReactNode } from 'react';

export type ChangelogTimelineEntry = {
  id: string;
  title: string;
  date: Date;
  // A day with nothing to highlight steps back, so the days that matter stand out.
  quiet: boolean;
  body: ReactNode;
};

// Entry dates are calendar days, stored as UTC midnight for the timeline.
const monthFormat = new Intl.DateTimeFormat('en-US', {
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});
export const changelogDayFormat = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  timeZone: 'UTC',
});

export function ChangelogTimeline({ entries }: { entries: ChangelogTimelineEntry[] }) {
  const months = Map.groupBy(entries, (entry) => monthFormat.format(entry.date));

  return (
    <div className="flex flex-col gap-8">
      {Array.from(months, ([month, items]) => (
        <section key={month}>
          <h2 className="sticky top-25 z-1 bg-fd-background/80 py-4 text-sm font-medium text-fd-muted-foreground backdrop-blur-sm xl:top-14">
            {month}
          </h2>
          <ol className="ms-3 border-s ps-6">
            {items.map((entry) => (
              <li
                key={entry.id}
                data-quiet={entry.quiet || undefined}
                className="group/entry pb-10 last:pb-0 data-quiet:pb-7"
              >
                <time
                  dateTime={entry.date.toISOString().slice(0, 10)}
                  className="relative mb-2 inline-block text-xs font-medium text-fd-primary tabular-nums"
                >
                  <span className="absolute -start-6 top-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-fd-primary rtl:translate-x-1/2" />
                  {changelogDayFormat.format(entry.date)}
                </time>
                <h3
                  id={entry.id}
                  tabIndex={-1}
                  className="mb-3 scroll-mt-48 text-xl font-semibold group-data-quiet/entry:mb-0 group-data-quiet/entry:text-base group-data-quiet/entry:font-medium group-data-quiet/entry:text-fd-muted-foreground xl:scroll-mt-36"
                >
                  {entry.title}
                </h3>
                <div className="prose">{entry.body}</div>
              </li>
            ))}
          </ol>
        </section>
      ))}
    </div>
  );
}
