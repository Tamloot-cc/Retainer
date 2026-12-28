import * as Collapsible from '@radix-ui/react-collapsible';
import { PanelRightClose, PanelRightOpen } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from './core.js';
import { Button } from './index.js';

/** Slides a panel in from the page's end edge and back out, by its Radix `data-state`. */
export const SIDE_SLIDE =
  'motion-safe:data-[state=open]:animate-sheet-in motion-safe:data-[state=closed]:animate-sheet-out rtl:[--sheet-enter:-100%]';

/** The one button that opens and closes a `SidePanel`. */
export function SidePanelToggle({
  open,
  pending = false,
  onClick,
  children,
}: {
  open: boolean;
  /** The panel is being prepared. */
  pending?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  const Icon = open ? PanelRightClose : PanelRightOpen;
  return (
    <Button
      touch
      disabled={pending}
      aria-expanded={open}
      className="aria-expanded:bg-hover"
      onClick={onClick}
    >
      <Icon size={15} aria-hidden className="rtl:-scale-x-100" />
      {children}
    </Button>
  );
}

/** Lays a page out with a `SidePanel` beside it, and clips the panel while it slides past the edge. */
export function SidePanelLayout({ panel, children }: { panel: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-w-0 overflow-x-clip">
      <div className="min-w-0 flex-1">{children}</div>
      {panel}
    </div>
  );
}

/**
 * A panel beside the page on a wide screen, where the page's header has its toggle. On a narrower
 * one it covers the page, so it shows that button itself. Only the panel moves: the page takes its new
 * width once, not on every frame. A page that loads with the panel open shows it without sliding.
 */
export function SidePanel({
  open,
  label,
  toggleLabel,
  onClose,
  children,
}: {
  open: boolean;
  /** Read by assistive technology as the panel's name. */
  label: string;
  toggleLabel: string;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <Collapsible.Root open={open} className="contents">
      <Collapsible.Content asChild>
        <aside
          aria-label={label}
          className={cn(
            SIDE_SLIDE,
            '[--side-panel:420px] fixed inset-y-0 end-0 z-40 flex w-full flex-col border-s border-border bg-background md:w-(--side-panel) lg:sticky lg:top-0 lg:h-[var(--page-height,100dvh)] lg:shrink-0 lg:data-[state=closed]:ms-[calc(var(--side-panel)*-1)]',
          )}
        >
          <div className="flex justify-end border-b border-border p-2 lg:hidden">
            <SidePanelToggle open={open} onClick={onClose}>
              {toggleLabel}
            </SidePanelToggle>
          </div>
          {children}
        </aside>
      </Collapsible.Content>
    </Collapsible.Root>
  );
}
