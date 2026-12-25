// biome-ignore-all lint/a11y/useSemanticElements: Sourced-value triggers can contain relation links; native buttons would nest interactive controls.
import { useLingui } from '@lingui/react/macro';
import * as Popper from '@radix-ui/react-popper';
import { Slot } from '@radix-ui/react-slot';
import * as TooltipPrimitive from '@radix-ui/react-tooltip';
import { Info } from 'lucide-react';
import { type ReactElement, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useDisplay } from '../locales/format.js';
import { cn, ShortcutKeys } from './core.js';

export function Tooltip({
  children,
  content,
  triggerLabel,
}: {
  children: ReactNode;
  content: ReactNode;
  triggerLabel?: string;
}) {
  const Trigger = triggerLabel ? 'button' : 'span';
  const [open, setOpen] = useState(false);
  // On a tap, focus arrives after the press and opens the tooltip, so a plain
  // toggle on click would shut it again. The click goes by whether it was open
  // at the press instead, and prevents the default so Radix's own click handler
  // doesn't close it.
  const openAtPress = useRef(false);
  return (
    <TooltipPrimitive.Provider delayDuration={150}>
      <TooltipPrimitive.Root open={open} onOpenChange={setOpen}>
        <TooltipPrimitive.Trigger asChild>
          <Trigger
            type={triggerLabel ? 'button' : undefined}
            role={triggerLabel ? undefined : 'button'}
            aria-label={triggerLabel}
            tabIndex={0}
            aria-expanded={open}
            onPointerDown={() => {
              openAtPress.current = open;
            }}
            onClick={(e) => {
              // A link inside the trigger still navigates.
              if ((e.target as Element).closest('a')) return;
              e.preventDefault();
              setOpen(!openAtPress.current);
              openAtPress.current = false;
            }}
            onKeyDown={(e) => {
              if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                e.preventDefault();
                setOpen((v) => !v);
              }
            }}
            className={
              triggerLabel
                ? 'flex size-7 items-center justify-center rounded-md focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:size-11'
                : 'cursor-help decoration-dotted underline-offset-4 focus:outline-none focus:ring-2 focus:ring-ring'
            }
          >
            {children}
          </Trigger>
        </TooltipPrimitive.Trigger>
        <TooltipPrimitive.Portal>
          <TooltipPrimitive.Content
            sideOffset={5}
            collisionPadding={12}
            className="z-50 max-w-[min(24rem,calc(100vw-1.5rem))] rounded-lg border border-border bg-popover p-3 text-sm text-foreground shadow-md"
          >
            {content}
          </TooltipPrimitive.Content>
        </TooltipPrimitive.Portal>
      </TooltipPrimitive.Root>
    </TooltipPrimitive.Provider>
  );
}

/** An info button beside `label` that says `children` in plain words. */
export function InfoHint({
  label,
  children,
  accessibleLabel,
}: {
  label: string;
  children: ReactNode;
  accessibleLabel?: string;
}) {
  const { t } = useLingui();
  const display = useDisplay();
  return (
    <span className="-my-1 flex shrink-0 items-center text-muted-foreground hover:text-foreground pointer-coarse:-my-3">
      <Tooltip content={children} triggerLabel={accessibleLabel ?? t`About ${display(label)}`}>
        <Info size={13} aria-hidden />
      </Tooltip>
    </span>
  );
}

/**
 * A heading or label with secondary guidance behind an info button beside it.
 * The button stays outside `children`, so a heading keeps its own name.
 */
export function WithHint({
  label,
  hint,
  className,
  children,
}: {
  /** What the button is about, for screen readers. */
  label: string;
  hint?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  if (!hint) return children;
  return (
    <div className={cn('flex min-w-0 items-center gap-0.5', className)}>
      {children}
      <InfoHint label={label}>{hint}</InfoHint>
    </div>
  );
}

/** Help on an existing control, without adding a tab stop or intercepting its click. */
export function ActionTooltip({
  label,
  shortcut,
  side = 'bottom',
  sideOffset = 6,
  children,
}: {
  label?: string;
  shortcut?: string | null;
  side?: 'top' | 'bottom' | 'right';
  sideOffset?: number;
  children: ReactElement;
}) {
  const hasContent = !!(label || shortcut);
  const id = useId();
  const trigger = useRef<HTMLElement>(null);
  const [open, setOpen] = useState<'focus' | 'hover' | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const keyboardFocus = useRef(false);
  const hide = () => {
    clearTimeout(timer.current);
    setOpen(null);
  };
  const leave = () => {
    clearTimeout(timer.current);
    if (!open) return;
    // Allow crossing the gap from the trigger to the tooltip.
    timer.current = setTimeout(() => setOpen(keyboardFocus.current ? 'focus' : null), 200);
  };

  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!open) return;
    // A hint must not take Escape away from a sheet, menu or editor.
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        clearTimeout(timer.current);
        setOpen(null);
      }
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [open]);

  return (
    <>
      <Slot
        ref={trigger}
        aria-describedby={open && hasContent ? id : undefined}
        onFocus={(event) => {
          keyboardFocus.current = event.currentTarget.matches(':focus-visible');
          if (hasContent && keyboardFocus.current) setOpen('focus');
        }}
        onBlur={() => {
          keyboardFocus.current = false;
          hide();
        }}
        onPointerEnter={(event) => {
          if (!hasContent || event.pointerType === 'touch') return;
          clearTimeout(timer.current);
          if (open) setOpen('hover');
          else timer.current = setTimeout(() => setOpen('hover'), 350);
        }}
        onPointerLeave={leave}
        onPointerDown={hide}
        onClick={hide}
      >
        {children}
      </Slot>
      {/* Positioning mounts only while open: a table holds hundreds of closed hints. */}
      {open && hasContent ? (
        <Popper.Root>
          <Popper.Anchor virtualRef={trigger} />
          {createPortal(
            <Popper.Content
              id={id}
              role="tooltip"
              data-action-tooltip=""
              data-hoverable={open === 'hover' ? '' : undefined}
              onPointerEnter={() => clearTimeout(timer.current)}
              onPointerLeave={leave}
              side={side}
              sideOffset={sideOffset}
              collisionPadding={12}
              hideWhenDetached
              className="z-[60] flex items-center gap-2 max-w-[min(18rem,calc(100vw-1.5rem))] rounded-md border border-border bg-popover px-2.5 py-1.5 text-xs text-foreground shadow-md wrap-anywhere data-hoverable:pointer-events-auto"
            >
              {label ? <span>{label}</span> : null}
              {shortcut ? <ShortcutKeys keys={shortcut} /> : null}
            </Popper.Content>,
            document.body,
          )}
        </Popper.Root>
      ) : null}
    </>
  );
}

/** Add schema help to a label or sort button without adding an icon. */
export function DescriptionTooltip({
  description,
  children,
}: {
  description?: string | null;
  children: ReactElement;
}) {
  if (!description?.trim()) return children;
  return (
    <TooltipPrimitive.Provider delayDuration={800}>
      <TooltipPrimitive.Root>
        <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
        <TooltipPrimitive.Portal>
          <TooltipPrimitive.Content
            side="bottom"
            sideOffset={5}
            collisionPadding={12}
            className="z-50 max-w-[min(22rem,calc(100vw-1.5rem))] whitespace-pre-wrap rounded-lg border border-border bg-popover p-2.5 text-sm text-foreground shadow-md [overflow-wrap:anywhere]"
          >
            {description}
          </TooltipPrimitive.Content>
        </TooltipPrimitive.Portal>
      </TooltipPrimitive.Root>
    </TooltipPrimitive.Provider>
  );
}
