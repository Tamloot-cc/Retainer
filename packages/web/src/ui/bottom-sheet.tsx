import { useLingui } from '@lingui/react/macro';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { type ComponentProps, type ReactNode, useRef, useState } from 'react';
import { Button } from './index.js';

/**
 * A modal panel that slides up from the bottom edge, for small details on a
 * phone (a meeting's card). Render it to open it. The page behind is dimmed;
 * a tap on it, the close button or Escape call `onClose`, and focus returns
 * to what opened it. It is at most 85% of the screen tall and scrolls inside;
 * `footer` stays in view at the bottom, clear of the phone's home bar.
 */
export function BottomSheet({
  onClose,
  title,
  description,
  heading,
  footer,
  onOpenAutoFocus,
  onCloseAutoFocus,
  children,
}: {
  onClose: () => void;
  /** Read by assistive technology as the sheet's name; shown as the heading unless `heading` is given. */
  title: string;
  /** Read by assistive technology only. */
  description: string;
  /** What to show in place of the plain title, e.g. a colour dot and the title. */
  heading?: ReactNode;
  footer?: ReactNode;
  onOpenAutoFocus?: ComponentProps<typeof DialogPrimitive.Content>['onOpenAutoFocus'];
  onCloseAutoFocus?: ComponentProps<typeof DialogPrimitive.Content>['onCloseAutoFocus'];
  children: ReactNode;
}) {
  const { t } = useLingui();
  const panel = useRef<HTMLDivElement>(null);
  // Rendered to open, so Radix has no trigger to return focus to: keep the opener.
  const [opener] = useState(() =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  return (
    <DialogPrimitive.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          data-testid="bottom-sheet-overlay"
          className="fixed inset-0 z-40 bg-overlay"
        />
        <DialogPrimitive.Content
          ref={panel}
          onOpenAutoFocus={
            onOpenAutoFocus ??
            ((event) => {
              event.preventDefault();
              panel.current?.focus();
            })
          }
          onCloseAutoFocus={
            onCloseAutoFocus ??
            ((event) => {
              event.preventDefault();
              if (opener?.isConnected) opener.focus({ preventScroll: true });
            })
          }
          className="fixed inset-x-0 bottom-0 z-50 flex max-h-[85dvh] flex-col rounded-t-xl border-t border-border bg-background pb-[env(safe-area-inset-bottom)] shadow-[0_-6px_20px_var(--shadow-ink)] outline-none motion-safe:animate-bottom-sheet-in"
        >
          <header className="flex min-h-14 shrink-0 items-center gap-2 border-b border-border ps-4 pe-1.5">
            {/* At most three lines, so a long title can't push the footer off a short screen. */}
            <DialogPrimitive.Title
              title={title}
              className="line-clamp-3 min-w-0 flex-1 py-2 text-base font-semibold [overflow-wrap:anywhere]"
            >
              {heading ?? title}
            </DialogPrimitive.Title>
            <DialogPrimitive.Close asChild>
              <Button variant="ghost" size="icon" aria-label={t`Close`} className="size-11">
                <X size={18} />
              </Button>
            </DialogPrimitive.Close>
          </header>
          <DialogPrimitive.Description className="sr-only">
            {description}
          </DialogPrimitive.Description>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3">
            {children}
          </div>
          {footer ? (
            <footer className="flex shrink-0 justify-end gap-2 border-t border-border px-4 py-2 [&_button]:min-h-11">
              {footer}
            </footer>
          ) : null}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
