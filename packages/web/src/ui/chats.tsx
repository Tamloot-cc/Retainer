import { useLingui } from '@lingui/react/macro';
import { Link, type LinkProps } from '@tanstack/react-router';
import {
  ArrowLeft,
  ArrowUp,
  CircleAlert,
  Image,
  Paperclip,
  Search,
  TriangleAlert,
  UserRound,
  UsersRound,
  Workflow,
} from 'lucide-react';
import {
  type ComponentProps,
  type ReactNode,
  type Ref,
  useEffect,
  useEffectEvent,
  useRef,
} from 'react';
import { objectColor } from './colors.js';
import { cn } from './core.js';
import { textDirection } from './direction.js';
import { initials } from './identity.js';
import { Button } from './index.js';
import { WhatsAppText } from './whatsapp-text.js';

/** The chats of a phone number: a list beside the open chat, or one at a time on a phone. */
export function ChatSplit({
  open,
  list,
  chat,
}: {
  /** Whether a chat is open: a phone then shows it instead of the list. */
  open: boolean;
  list: ReactNode;
  chat: ReactNode;
}) {
  return (
    <div className="grid min-h-0 flex-1 text-sm md:grid-cols-[20rem_minmax(0,1fr)]">
      <div
        className={cn(
          'flex min-h-0 min-w-0 flex-col border-border md:border-e',
          open && 'max-md:hidden',
        )}
      >
        {list}
      </div>
      <div className={cn('flex min-h-0 min-w-0 flex-col', !open && 'max-md:hidden')}>{chat}</div>
    </div>
  );
}

export function ChatTools({ children }: { children: ReactNode }) {
  return (
    <search className="flex shrink-0 flex-col gap-2 border-b border-border p-3">{children}</search>
  );
}

export function ChatFilters({ children }: { children: ReactNode }) {
  return <div className="flex gap-2 [&>*]:min-w-0 [&>*]:flex-1">{children}</div>;
}

export function ChatSearch({ label, ...props }: ComponentProps<'input'> & { label: string }) {
  return (
    <label className="flex h-8 items-center gap-2 rounded-md border border-input px-2.5 focus-within:ring-2 focus-within:ring-ring pointer-coarse:h-11">
      <Search size={14} aria-hidden className="shrink-0 text-muted-foreground" />
      <input
        type="search"
        aria-label={label}
        placeholder={label}
        {...props}
        className="h-full min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground pointer-coarse:text-base [&::-webkit-search-cancel-button]:hidden"
      />
    </label>
  );
}

/** Calls `onReach` whenever this end of the scrolling area it sits in comes near. */
export function ReachEnd({ busy, onReach }: { busy: boolean; onReach: () => void }) {
  const mark = useRef<HTMLDivElement>(null);
  const reach = useEffectEvent(onReach);
  useEffect(() => {
    const element = mark.current;
    if (busy || !element || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some(({ isIntersecting }) => isIntersecting)) reach();
      },
      { root: element.parentElement, rootMargin: '300px 0px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [busy]);
  return <div ref={mark} aria-hidden />;
}

/**
 * The scrolling rows. `onUse` says whether someone is on them: a pointer over
 * them, a key that moves through them, or scrolled away from the top.
 */
export function ChatRows({
  label,
  onUse,
  fresh,
  after,
  ref,
  children,
}: {
  label: string;
  onUse: (using: boolean) => void;
  /** The `NewChats` button, over the first row. */
  fresh?: ReactNode;
  /** What follows the rows inside the scrolling area. */
  after?: ReactNode;
  ref?: Ref<HTMLDivElement>;
  children: ReactNode;
}) {
  const use = useRef({ pointer: false, keyboard: false, scrolled: false });
  const set = (change: Partial<typeof use.current>) => {
    Object.assign(use.current, change);
    onUse(Object.values(use.current).some(Boolean));
  };
  return (
    // The button is outside the scrolling area, and the pointer on it is still on the rows.
    // biome-ignore lint/a11y/noStaticElementInteractions: watches what is used; nothing here acts.
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      onPointerEnter={() => set({ pointer: true })}
      onPointerLeave={() => set({ pointer: false })}
      onFocus={(event) => set({ keyboard: event.target.matches(':focus-visible') })}
      onBlur={() => set({ keyboard: false })}
    >
      {fresh}
      <div
        ref={ref}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
        onScroll={(event) => set({ scrolled: event.currentTarget.scrollTop > 0 })}
      >
        <ul aria-label={label}>{children}</ul>
        {after}
      </div>
    </div>
  );
}

/** Shown over the first row while new chats wait, so no row moves by itself. */
export function NewChats({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <div className="absolute inset-x-0 top-0 z-10 flex justify-center">
      <button
        type="button"
        onClick={onClick}
        className="-mt-3 inline-flex h-6 items-center gap-1 rounded-full bg-foreground pe-2.5 ps-2 text-xs font-medium text-background shadow-md after:absolute after:-inset-y-2.5 after:inset-x-1/3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        <ArrowUp size={13} aria-hidden />
        {children}
      </button>
    </div>
  );
}

/** Whose chat it is: their initials in their object's colour, or an icon. */
export function ContactAvatar({
  name,
  object,
  several = false,
}: {
  /** Null when there is only a number. */
  name: string | null;
  object?: string | undefined;
  several?: boolean;
}) {
  return (
    <span
      aria-hidden
      data-color={object && objectColor(object)}
      className={cn(
        'inline-flex size-9 shrink-0 items-center justify-center rounded-full text-xs font-semibold',
        object ? 'category-tag' : 'bg-muted text-muted-foreground',
      )}
    >
      {several ? (
        <UsersRound size={16} />
      ) : name ? (
        <span data-initials={initials(name)} className="record-initials" />
      ) : (
        <UserRound size={16} />
      )}
    </span>
  );
}

type Trouble = 'failed' | 'uncertain';

function TroubleMark({ kind, children }: { kind: Trouble; children: ReactNode }) {
  const Icon = kind === 'failed' ? CircleAlert : TriangleAlert;
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1',
        kind === 'failed' ? 'text-destructive' : 'text-warning',
      )}
    >
      <Icon size={13} aria-hidden className="shrink-0" />
      {children}
    </span>
  );
}

/** One chat in the list. The open one is highlighted by its link. */
export function ChatRow({
  link,
  avatar,
  name,
  time,
  author,
  text,
  tags,
  trouble,
}: {
  link: LinkProps;
  avatar: ReactNode;
  name: string;
  time: ReactNode;
  /** Who sent the last message, when it was the workspace. */
  author?: string | undefined;
  text: string;
  tags: ReactNode;
  trouble?: { kind: Trouble; label: string } | undefined;
}) {
  return (
    <li>
      <Link
        {...link}
        data-chat-row=""
        className="grid grid-cols-[2.25rem_minmax(0,1fr)] gap-2.5 border-b border-border px-3 py-2.5 hover:bg-hover focus-visible:-outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring aria-[current=page]:bg-selection"
      >
        {avatar}
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline justify-between gap-2">
            <bdi dir={textDirection(name)} className="min-w-0 truncate font-medium">
              {name}
            </bdi>
            <span className="shrink-0 text-xs text-muted-foreground">{time}</span>
          </span>
          {/* As wide as its text, so the start of the text shows in either direction. */}
          <span className="flex min-w-0 text-secondary-foreground">
            <span dir={textDirection(text)} className="min-w-0 truncate">
              {author ? (
                <>
                  <bdi>{author}</bdi>:{' '}
                </>
              ) : null}
              {text}
            </span>
          </span>
          <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
            {tags}
            {trouble ? <TroubleMark kind={trouble.kind}>{trouble.label}</TroubleMark> : null}
          </span>
        </span>
      </Link>
    </li>
  );
}

/** Rows in the shape of the chats that are loading. */
export function ChatGhosts({ label }: { label: string }) {
  return (
    <div role="status" className="min-h-0 flex-1 overflow-hidden">
      <span className="sr-only">{label}</span>
      {[0, 1, 2, 3, 4, 5].map((row) => (
        <div
          key={row}
          aria-hidden
          className="grid motion-safe:animate-pulse grid-cols-[2.25rem_minmax(0,1fr)] gap-2.5 border-b border-border p-3"
        >
          <span className="size-9 rounded-full bg-muted" />
          <span className="flex flex-col justify-center gap-2">
            <span className="h-2.5 w-2/5 rounded-sm bg-muted" />
            <span className="h-2.5 w-4/5 rounded-sm bg-muted" />
          </span>
        </div>
      ))}
    </div>
  );
}

/** A line that stays under what it is about, such as a refresh that failed. */
export function ChatNote({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-border bg-muted px-3 py-2 text-xs"
    >
      {children}
    </div>
  );
}

/** Who the open chat is with. `back` returns a phone to the list. */
export function ChatHead({
  back,
  avatar,
  title,
  detail,
  ref,
}: {
  back: LinkProps;
  avatar: ReactNode;
  title: ReactNode;
  detail?: ReactNode;
  ref?: Ref<HTMLHeadingElement>;
}) {
  const { t } = useLingui();
  return (
    <div className="flex min-h-15 shrink-0 items-center gap-3 border-b border-border px-3 py-2 md:px-5">
      <Button asChild variant="ghost" size="icon" className="-ms-2 -me-2 size-11 md:hidden">
        <Link {...back} aria-label={t`Back to chats`}>
          <ArrowLeft size={18} aria-hidden className="rtl:-scale-x-100" />
        </Link>
      </Button>
      <span className="max-md:hidden">{avatar}</span>
      <div className="min-w-0 flex-1">
        <h2
          ref={ref}
          tabIndex={-1}
          className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 font-semibold outline-none"
        >
          {title}
        </h2>
        {detail ? <p className="text-xs text-muted-foreground tabular-nums">{detail}</p> : null}
      </div>
    </div>
  );
}

/** One message: the person's at the start side, the workspace's at the end side. */
export function ChatMessage({
  day,
  out,
  text,
  attachment,
  buttons,
  author,
  time,
  trouble,
}: {
  /** The day it opens, shown above the first message of each day. */
  day?: string | undefined;
  out: boolean;
  text: string | null;
  attachment?: { image: boolean; label: string } | undefined;
  buttons: string[];
  author?: string | undefined;
  time: ReactNode;
  trouble?: { kind: Trouble; label: string } | undefined;
}) {
  const Icon = attachment?.image ? Image : Paperclip;
  return (
    <div className="flex flex-col gap-2.5">
      {day ? (
        <h3 className="self-center py-1 text-xs font-medium text-muted-foreground">{day}</h3>
      ) : null}
      <div
        className={cn(
          'flex max-w-[86%] flex-col gap-1 md:max-w-[min(76%,32.5rem)]',
          out ? 'items-end self-end' : 'items-start self-start',
        )}
      >
        <div
          className={cn(
            'min-w-0 max-w-full overflow-hidden rounded-2xl border',
            out ? 'rounded-ee-sm' : 'rounded-es-sm',
            trouble
              ? 'border-dashed border-input bg-background'
              : out
                ? 'border-transparent bg-muted'
                : 'border-border bg-background',
          )}
        >
          <div className="flex flex-col gap-1.5 px-3 py-2">
            {attachment ? (
              <span className="flex items-center gap-2 text-secondary-foreground">
                <Icon size={16} aria-hidden className="shrink-0" />
                {attachment.label}
              </span>
            ) : null}
            {text ? <WhatsAppText>{text}</WhatsAppText> : null}
          </div>
          {buttons.map((label, i) => (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: a sent template's buttons never reorder.
              key={i}
              dir={textDirection(label)}
              className="border-t border-border px-3 py-1.5 text-center font-medium text-secondary-foreground"
            >
              {label}
            </div>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 px-1 text-xs text-muted-foreground">
          {trouble ? <TroubleMark kind={trouble.kind}>{trouble.label}</TroubleMark> : null}
          {author ? (
            <span className="inline-flex min-w-0 items-center gap-1">
              <Workflow size={12} aria-hidden className="shrink-0" />
              <bdi className="wrap-anywhere">{author}</bdi>
            </span>
          ) : null}
          {time}
        </div>
      </div>
    </div>
  );
}

/** Where a box to write in would be. */
export function ChatFoot({ children }: { children: ReactNode }) {
  return (
    <div className="mx-3 flex shrink-0 flex-col gap-0.5 border-t border-border py-2.5 text-center text-xs text-muted-foreground md:mx-5">
      {children}
    </div>
  );
}

/** A centred line for an area with nothing to show. */
export function ChatBlank({ children }: { children: ReactNode }) {
  return (
    <div className="m-auto flex max-w-sm flex-col items-center gap-3 px-5 py-8 text-center text-secondary-foreground">
      {children}
    </div>
  );
}
