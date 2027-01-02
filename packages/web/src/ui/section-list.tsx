import { ChevronLeft, ChevronRight, type LucideIcon } from 'lucide-react';
import { type ReactNode, useLayoutEffect, useRef } from 'react';

export type SectionGroup<T extends string> = {
  title: string;
  items: {
    value: T;
    label: string;
    icon?: LucideIcon | undefined;
    /** Where the section stands, such as On. */
    status?: { label: string; good: boolean } | undefined;
  }[];
};

/**
 * Sections read one at a time, with a list of them beside. On a phone the
 * list comes first, and a section opens in its place.
 */
export function SectionList<T extends string>({
  label,
  groups,
  value,
  onChange,
  children,
}: {
  label: string;
  groups: SectionGroup<T>[];
  /** The one that was opened, if it is still there. Without one a wide screen shows the first. */
  value: T | undefined;
  onChange: (value: T | undefined) => void;
  children: (current: T) => ReactNode;
}) {
  const items = groups.flatMap(({ items }) => items);
  const opened = items.find((item) => item.value === value)?.value;
  const current = opened ?? items[0]?.value;
  const root = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const last = useRef(opened);
  // On a phone the button just pressed is hidden. Focus goes to what took its place.
  useLayoutEffect(() => {
    const from = last.current;
    last.current = opened;
    const focused = document.activeElement;
    if (from === opened || !(focused instanceof HTMLElement) || !root.current?.contains(focused))
      return;
    if (focused.offsetParent) return;
    const row = root.current.querySelector<HTMLElement>(`[data-section="${from}"]`);
    (opened ? back.current : row)?.focus();
  }, [opened]);
  if (!current) return null;
  return (
    <div ref={root} className="grid gap-8 md:grid-cols-[200px_minmax(0,1fr)] md:gap-10">
      <nav
        aria-label={label}
        className={`flex-col gap-5 text-sm ${opened ? 'hidden md:flex' : 'flex'}`}
      >
        {groups.map(({ title, items }) => (
          <div key={title} className="flex flex-col gap-0.5">
            <h2 className="px-2.5 pb-1 text-xs font-medium text-muted-foreground">{title}</h2>
            {items.map(({ value, label, icon: Icon, status }) => (
              <button
                key={value}
                type="button"
                data-section={value}
                aria-current={value === current ? 'page' : undefined}
                onClick={() => onChange(value)}
                className={`flex min-h-8 items-center gap-2.5 rounded-md px-2.5 text-start focus-visible:outline-2 focus-visible:outline-ring max-md:min-h-11 ${value === current ? 'md:bg-accent/10 md:font-medium md:text-accent' : 'text-secondary-foreground hover:bg-hover'}`}
              >
                {Icon ? <Icon size={16} aria-hidden className="shrink-0" /> : null}
                <span className="min-w-0 flex-1">{label}</span>
                {status ? (
                  <span className={status.good ? 'text-success' : 'text-muted-foreground'}>
                    {status.label}
                  </span>
                ) : null}
                <ChevronRight
                  size={14}
                  aria-hidden
                  className="text-muted-foreground md:hidden rtl:rotate-180"
                />
              </button>
            ))}
          </div>
        ))}
      </nav>
      <div className={`min-w-0 flex-col gap-4 ${opened ? 'flex' : 'hidden md:flex'}`}>
        <button
          ref={back}
          type="button"
          onClick={() => onChange(undefined)}
          className="inline-flex min-h-11 w-fit items-center gap-1 text-sm font-medium md:hidden"
        >
          <ChevronLeft size={16} aria-hidden className="rtl:rotate-180" />
          {label}
        </button>
        {children(current)}
      </div>
    </div>
  );
}
