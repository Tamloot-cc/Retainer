import { useLingui } from '@lingui/react/macro';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { createContext, type ReactNode, useContext, useMemo, useRef, useState } from 'react';
import { cn } from './core.js';
import { Button } from './index.js';
import { composing, DISMISS_SHORTCUT, SHORTCUT_LAYER } from './keyboard.js';
import { ShortcutSheetContext } from './shortcut-page.js';
import { SIDE_SLIDE } from './side-panel.js';

const Presence = createContext({ open: true, onClosed: () => {} });

/**
 * Lets a `Sheet` slide out. Keep it mounted and give it the open item, or undefined when there is
 * none; it renders the last one until its sheet is gone. Items are compared by reference, so an
 * item must be stable between renders.
 */
export function SheetPresence<T>({
  item,
  children,
}: {
  item: T | undefined;
  children: (item: T) => ReactNode;
}) {
  const [last, setLast] = useState(item);
  if (item !== undefined && item !== last) setLast(item);
  const open = item !== undefined;
  const state = useMemo(() => ({ open, onClosed: () => setLast(undefined) }), [open]);
  const shown = item ?? last;
  return shown === undefined ? null : (
    <Presence.Provider value={state}>{children(shown)}</Presence.Provider>
  );
}

/**
 * A panel that slides in from the right edge over the page, for a record
 * opened from a list. Render it to open it, inside a `SheetPresence` so it can
 * slide out when it closes. It is non-modal: the page behind stays usable, so opening another row swaps the content without
 * closing the sheet first. The close button and Escape call `onClose`;
 * layers inside it (an inline editor, a dialog) get Escape first.
 */
export function Sheet({
  onClose,
  eyebrow,
  title,
  description,
  actions,
  avatar,
  subtitle,
  getReturnFocus,
  children,
}: {
  onClose: () => void;
  eyebrow?: string;
  /** Read by assistive technology as the sheet's name; shown as the heading. */
  title: string;
  /** Read by assistive technology only. */
  description: string;
  actions?: ReactNode;
  avatar?: ReactNode;
  subtitle?: ReactNode;
  getReturnFocus?: (opener: Element | null) => HTMLElement | null;
  children: ReactNode;
}) {
  const { t } = useLingui();
  const { open, onClosed } = useContext(Presence);
  const panel = useRef<HTMLDivElement>(null);
  const opener = useRef<Element | null>(null);
  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      modal={false}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Content
          ref={panel}
          data-shortcut-sheet=""
          onOpenAutoFocus={(e) => {
            // Focus the panel itself rather than its first control.
            e.preventDefault();
            opener.current = document.activeElement;
            panel.current?.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (event.repeat || composing(event)) event.preventDefault();
          }}
          onCloseAutoFocus={() => {
            // Keep focus on any page control the user moved to while the sheet was open.
            if (document.activeElement === document.body) {
              getReturnFocus?.(opener.current)?.focus({ preventScroll: true });
            }
            if (!open) onClosed();
          }}
          // Clicking the list behind opens another record; it must not close the sheet.
          onInteractOutside={(e) => {
            if (
              e.detail.originalEvent.type === 'focusin' &&
              e.target instanceof Element &&
              !e.target.closest(SHORTCUT_LAYER)
            )
              opener.current = document.activeElement;
            e.preventDefault();
          }}
          className={cn(
            SIDE_SLIDE,
            'fixed inset-y-0 end-0 z-40 flex w-full flex-col border-s border-border bg-background shadow-[-6px_0_20px_var(--shadow-ink)] outline-none sm:w-[min(38rem,92vw)] rtl:shadow-[6px_0_20px_var(--shadow-ink)]',
          )}
        >
          <header className="flex h-12 shrink-0 items-center gap-1 border-b border-border ps-4 pe-2">
            <div className="min-w-0 flex-1 truncate text-sm text-muted-foreground first-letter:uppercase">
              {eyebrow}
            </div>
            {actions}
            <DialogPrimitive.Close asChild>
              <Button
                variant="ghost"
                size="icon"
                aria-label={t`Close`}
                shortcut={DISMISS_SHORTCUT}
                className="pointer-coarse:size-11"
              >
                <X size={16} />
              </Button>
            </DialogPrimitive.Close>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain [--sticky-top:0px] [scrollbar-gutter:stable]">
            <div className="flex flex-col gap-6 px-5 py-5">
              <div className="flex min-w-0 items-start gap-3">
                {avatar}
                <div className="min-w-0">
                  <DialogPrimitive.Title className="text-xl font-semibold tracking-tight [overflow-wrap:anywhere]">
                    {title}
                  </DialogPrimitive.Title>
                  {subtitle ? (
                    <div className="mt-1 text-xs text-muted-foreground">{subtitle}</div>
                  ) : null}
                </div>
              </div>
              <DialogPrimitive.Description className="sr-only">
                {description}
              </DialogPrimitive.Description>
              <ShortcutSheetContext.Provider value={true}>{children}</ShortcutSheetContext.Provider>
            </div>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
