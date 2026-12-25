import { type ClassValue, clsx } from 'clsx';
import { createContext, type ReactNode } from 'react';
import { twMerge } from 'tailwind-merge';
import { categoryColor } from './colors.js';

export const cn = (...inputs: ClassValue[]) => twMerge(clsx(inputs));

/** The status colours a badge or a timeline icon can take. */
export type Tone = 'neutral' | 'pending' | 'success' | 'error';

/** The look of every floating panel: popovers, pickers, menus and in-place editors. */
// Items on a tinted panel use the canvas color for their hover surface.
export const PANEL =
  'z-50 rounded-lg border border-border bg-popover text-foreground shadow-lg [--hover:var(--background)]';
/** Where floating panels sit against their trigger. */
export const PLACEMENT = { sideOffset: 4, collisionPadding: 12 } as const;

/**
 * For `onCloseAutoFocus`: hands focus back to `trigger` only if nobody has moved
 * it. Radix does so a moment after closing, and taking focus then would close
 * what the person has just opened. When a panel goes, focus falls to the page or
 * to the dialog it was in, and both contain the trigger.
 */
export function keepMovedFocus(event: Event, trigger: Element | null) {
  if (!document.activeElement?.contains(trigger)) event.preventDefault();
}

/** Focuses the first control in `root`, selecting a text box's contents. */
export function focusFirst(root: HTMLElement | null) {
  const first = root?.querySelector<HTMLElement>(
    'input:not([type=hidden]):not(:disabled),select:not(:disabled),textarea:not(:disabled),button:not(:disabled),[tabindex="0"]',
  );
  first?.focus();
  if (first instanceof HTMLInputElement && first.type === 'text') first.select();
}

/** Hover and selected backgrounds for the cells of a clickable row (`group` on the row). */
export const ROW_STATE = 'group-hover:bg-hover group-data-selected:bg-selection';

/**
 * Whether a click on a clickable area (a grid row, a field value) is meant
 * for the area itself: not on a control inside it, and not ending a text
 * selection. Tooltip triggers (`role="button"`) wrap most values, so they
 * count as the area.
 */
export function isPlainClick(e: { target: EventTarget | null; currentTarget: EventTarget | null }) {
  const target = e.target instanceof Element ? e.target : null;
  // React bubbles events from portals (popovers, dialogs) through their owner;
  // a click in a layer outside this element isn't a click on it.
  if (target && e.currentTarget instanceof Node && !e.currentTarget.contains(target)) return false;
  if (target?.closest('a,button,input,select,textarea,label,[role="switch"]')) return false;
  return !window.getSelection()?.toString();
}

/** Whether the page lives inside the shell's navigation drawer root. */
export const NavigationContext = createContext(false);

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="rounded-sm border border-border bg-background px-1 font-sans text-[10px] font-medium text-muted-foreground">
      {children}
    </kbd>
  );
}

/** A sequence of keycaps. Chord modifiers are separate keys, and alternative
 * keys keep their separator. The same strings can be searched as plain text. */
export function ShortcutKeys({ keys }: { keys: string }) {
  return (
    <span dir="ltr" className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap">
      {keys
        .split(/( or | \/ |⌘|Ctrl\+|Shift\+)/)
        .filter(Boolean)
        .map((part, index) => {
          // A keycap is stateless and represents an occurrence in a fixed sequence.
          const identity = `${index}-${part}`;
          return part.startsWith(' ') ? (
            <span key={identity} className="text-[10px] text-muted-foreground">
              {part.trim()}
            </span>
          ) : (
            <Kbd key={identity}>{part.replace(/\+$/, '')}</Kbd>
          );
        })}
    </span>
  );
}

export type BadgeTone = Tone | 'quiet';
/**
 * A short label in a box; `tone` colours it by status. The box marks an
 * exception or something to act on. The `quiet` tone drops it for the normal
 * case, such as Active or Done, which is then plain text.
 */
export function Badge({ children, tone = 'neutral' }: { children: ReactNode; tone?: BadgeTone }) {
  if (tone === 'quiet')
    return (
      <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
        {children}
      </span>
    );
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-sm border px-1.5 py-px text-xs font-medium',
        tone === 'pending'
          ? 'border-warning/40 text-warning'
          : tone === 'success'
            ? 'border-success/40 text-success'
            : tone === 'error'
              ? 'border-destructive/30 text-destructive'
              : 'border-border text-muted-foreground',
      )}
    >
      {children}
    </span>
  );
}

/** Categorical values use identity colors; status badges keep their semantic tones. */
export function CategoryTag({
  value,
  children,
  known = true,
}: {
  value: string;
  children: ReactNode;
  known?: boolean;
}) {
  if (!known) return <Badge>{children}</Badge>;
  return (
    <span
      data-color={categoryColor(value)}
      className="category-tag inline-flex min-w-0 items-center gap-1 rounded-sm px-1.5 py-px text-xs font-medium"
    >
      {children}
    </span>
  );
}
