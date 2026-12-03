import type { ReactNode } from 'react';

// Changelog entries sort their items by how much a reader needs them:
// <HeadsUp> for a change people must act on or will notice missing,
// <Highlight> for the few features worth knowing about, and <More> for the
// rest, folded so a day can be scanned from its highlights alone.

// Shared by both cards; the first bold phrase of a card reads as its title.
const card =
  'not-prose my-3 rounded-lg border px-4 py-3 leading-relaxed [&_a]:font-medium [&_a]:underline [&_strong]:font-semibold [&>p>strong:first-child]:block [&>p]:m-0';

export function HeadsUp({
  label = 'Heads up',
  children,
}: {
  label?: 'Heads up' | 'Action needed';
  children: ReactNode;
}) {
  return (
    <div
      className={`${card} border-amber-500/40 bg-amber-500/8 text-sm dark:border-amber-400/30 dark:bg-amber-400/8`}
    >
      <p className="mb-1! flex items-center gap-1.5 text-xs font-semibold tracking-wide text-amber-800 uppercase dark:text-amber-300">
        <svg viewBox="0 0 16 16" aria-hidden="true" className="size-3.5 fill-current">
          <path d="M8 1.5a1 1 0 0 1 .87.5l6.5 11.25A1 1 0 0 1 14.5 14.75h-13a1 1 0 0 1-.87-1.5L7.13 2A1 1 0 0 1 8 1.5Zm0 4a.75.75 0 0 0-.75.75v3.5a.75.75 0 0 0 1.5 0v-3.5A.75.75 0 0 0 8 5.5Zm0 6.25a.9.9 0 1 0 0 1.8.9.9 0 0 0 0-1.8Z" />
        </svg>
        {label}
      </p>
      {children}
    </div>
  );
}

export function Highlight({ children }: { children: ReactNode }) {
  return (
    <div
      className={`${card} bg-fd-card text-[0.9375rem] shadow-xs [&_a]:text-fd-primary [&_code]:rounded [&_code]:bg-fd-muted [&_code]:px-1 [&_code]:text-[0.8125rem] [&_strong]:text-fd-foreground [&>p>strong:first-child]:mb-0.5 [&>p]:text-fd-muted-foreground`}
    >
      {children}
    </div>
  );
}

// `count` is filled in by remarkChangelog (lib/changelog.ts) from the folded list.
export function More({ count: counted, children }: { count?: string; children: ReactNode }) {
  const count = Number(counted);
  return (
    <details className="group/more mt-3 group-data-quiet/entry:mt-1">
      <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 rounded-md text-sm font-medium text-fd-muted-foreground select-none hover:text-fd-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fd-ring [&::-webkit-details-marker]:hidden">
        <svg
          viewBox="0 0 16 16"
          aria-hidden="true"
          className="size-3.5 fill-none stroke-current stroke-2 transition-transform group-open/more:rotate-90 motion-reduce:transition-none"
        >
          <path d="m6 3.5 4.5 4.5L6 12.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <span className="group-open/more:hidden">
          {count} smaller {count === 1 ? 'change' : 'changes'}
        </span>
        <span className="hidden group-open/more:inline">Hide smaller changes</span>
      </summary>
      <div className="text-sm [&_li]:my-1.5 [&_ul]:mt-2">{children}</div>
    </details>
  );
}
