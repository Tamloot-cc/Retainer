import { ArrowRight, ChevronRight, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

export type RunEdge = {
  label: string;
  /** What starts or ends it: any one of these. */
  titles: string[];
  text: string | null;
  onOpen: () => void;
};
export type RunChannel = {
  key: string;
  icon: LucideIcon;
  name: string;
  /** The mailbox or number, or what to say when it is missing. */
  address: string;
  missing?: boolean;
  /** What it does there: "Writes and answers". */
  does: string | null;
  onOpen: () => void;
};

/** Where work starts, how it reaches people, and where it ends. Each part leads to its setup. */
export function RunMap({
  label,
  starts,
  reaches,
  channels,
  nobody,
  ends,
}: {
  label: string;
  starts: RunEdge;
  /** The title over the channels. */
  reaches: string;
  channels: RunChannel[];
  /** What stands in for the channels when there are none. */
  nobody: ReactNode;
  ends: RunEdge;
}) {
  const arrow = (
    <span aria-hidden className="flex items-center justify-center text-muted-foreground">
      <ArrowRight size={16} className="rotate-90 lg:rotate-0 lg:rtl:rotate-180" />
    </span>
  );
  return (
    <section
      aria-label={label}
      className="grid gap-3 rounded-xl bg-muted p-2 text-sm lg:grid-cols-[minmax(0,1fr)_1.5rem_minmax(0,2.4fr)_1.5rem_minmax(0,1fr)] lg:items-center"
    >
      <Edge {...starts} />
      {arrow}
      <div className="flex min-w-0 flex-col gap-1 rounded-lg border border-border bg-background px-2 py-3 sm:px-4">
        <h2 className="px-2 text-xs font-medium text-muted-foreground sm:px-0">{reaches}</h2>
        {channels.length ? (
          <ul className="flex flex-col">
            {channels.map(({ key, ...channel }) => (
              <li key={key}>
                <ChannelRow {...channel} />
              </li>
            ))}
          </ul>
        ) : (
          <div className="px-2 sm:px-0">{nobody}</div>
        )}
      </div>
      {arrow}
      <Edge {...ends} />
    </section>
  );
}

function Edge({ label, titles, text, onOpen }: RunEdge) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group flex min-w-0 flex-col gap-0.5 rounded-lg px-3 py-2 text-start focus-visible:outline-2 focus-visible:outline-ring"
    >
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      {titles.map((title) => (
        <span
          key={title}
          dir="auto"
          className="line-clamp-3 w-fit max-w-full font-medium wrap-anywhere underline-offset-4 group-hover:underline"
        >
          {title}
        </span>
      ))}
      {text ? (
        <span
          dir="auto"
          className="line-clamp-3 w-fit max-w-full text-muted-foreground wrap-anywhere"
        >
          {text}
        </span>
      ) : null}
    </button>
  );
}

function ChannelRow({ icon: Icon, name, address, missing, does, onOpen }: Omit<RunChannel, 'key'>) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="grid min-h-9 w-full grid-cols-[1rem_5rem_minmax(0,1fr)_auto_1rem] items-center gap-x-2.5 rounded-md px-2 text-start hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring max-sm:grid-cols-[1rem_minmax(0,1fr)_auto_1rem] max-sm:py-1.5 sm:-mx-2 sm:w-[calc(100%+1rem)] pointer-coarse:min-h-11"
    >
      <Icon size={16} aria-hidden className="text-muted-foreground" />
      <span className="font-medium">{name}</span>
      <span className="truncate max-sm:order-last max-sm:col-span-2 max-sm:col-start-2 max-sm:text-muted-foreground">
        {missing ? address : <bdi dir="ltr">{address}</bdi>}
      </span>
      <span className="text-muted-foreground">{does}</span>
      <ChevronRight size={14} aria-hidden className="text-muted-foreground rtl:rotate-180" />
    </button>
  );
}
