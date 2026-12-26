import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { Slot } from '@radix-ui/react-slot';
import {
  type HistoryState,
  Link,
  type LinkProps,
  useLocation,
  useRouter,
  useSearch,
} from '@tanstack/react-router';
import { cva } from 'class-variance-authority';
import {
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Maximize2,
  Menu,
  PanelRightClose,
  PanelRightOpen,
  TriangleAlert,
  X,
} from 'lucide-react';
import {
  type ComponentProps,
  type CSSProperties,
  type HTMLAttributes,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { Badge, cn, isPlainClick, NavigationContext, ROW_STATE } from './core.js';
import { composing, DISMISS_SHORTCUT, useEditorViewShortcut } from './keyboard.js';
import { ApiName, DescriptionLine } from './layout.js';
import { CYCLE, LogoMark } from './logo-mark.js';
import { commonMessages } from './messages.js';
import { usePhoneLayout } from './phone-layout.js';

declare module '@tanstack/react-router' {
  interface HistoryState {
    /** The history index of the list whose row opened this page, so its crumb can go back to it. */
    fromList?: number;
  }
}

import { ActionTooltip, InfoHint, Tooltip, WithHint } from './tooltip.js';
import { isAgentView, VIEW_NAMES, ViewContext } from './view-level.js';

// Adapted from shadcn/ui Button (MIT); see THIRD_PARTY.md.
const buttonVariants = cva(
  'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        primary:
          'bg-primary text-primary-foreground hover:shadow-[inset_0_0_0_1px_var(--primary-foreground)]',
        destructive:
          'bg-destructive text-destructive-foreground hover:shadow-[inset_0_0_0_1px_var(--destructive-foreground)]',
        outline: 'border border-input bg-background hover:bg-hover',
        ghost: 'hover:bg-hover text-muted-foreground hover:text-foreground',
      },
      size: {
        default: 'h-8 px-3',
        small: 'h-8 px-2 text-xs md:h-6',
        icon: 'h-8 w-8 px-0',
        iconSmall: 'h-8 w-8 px-0 md:h-6 md:w-6',
      },
    },
    defaultVariants: { variant: 'outline', size: 'default' },
  },
);
/** Defaults to `type="button"`, so only an explicit submit button submits a form. */
export function Button({
  variant = 'outline',
  size = 'default',
  asChild,
  touch = false,
  className,
  tooltip,
  tooltipSide,
  tooltipSideOffset,
  shortcut,
  title,
  ...props
}: ComponentProps<'button'> & {
  variant?: 'primary' | 'destructive' | 'outline' | 'ghost';
  size?: 'default' | 'small' | 'icon' | 'iconSmall';
  asChild?: boolean;
  /** Grow to a 44 px target on touch screens. */
  touch?: boolean;
  /** Optional help. Icon sizes use the accessible label by default. */
  tooltip?: string;
  tooltipSide?: 'top' | 'bottom' | 'right';
  tooltipSideOffset?: number;
  /** Pass null when a control temporarily has no shortcut. */
  shortcut?: string | null;
}) {
  const C = asChild ? Slot : 'button';
  const iconOnly = size === 'icon' || size === 'iconSmall';
  const hint = tooltip ?? (iconOnly ? (title ?? props['aria-label']) : undefined);
  const control = (
    <C
      type={asChild ? undefined : 'button'}
      className={cn(
        buttonVariants({ variant, size }),
        touch && (iconOnly ? 'pointer-coarse:size-11' : 'pointer-coarse:min-h-11'),
        className,
      )}
      title={hint ? undefined : title}
      {...props}
    />
  );
  return hint || shortcut !== undefined ? (
    <ActionTooltip
      label={hint}
      shortcut={shortcut}
      side={tooltipSide}
      sideOffset={tooltipSideOffset}
    >
      {control}
    </ActionTooltip>
  ) : (
    control
  );
}
/** A text-like field. Checkboxes, radios and switches are `Checkbox`, `Radio` and `Switch`. */
export function Input({ touch = false, ...props }: ComponentProps<'input'> & { touch?: boolean }) {
  return (
    <input
      {...props}
      className={cn(
        'h-8 w-full min-w-0 rounded-md border border-input bg-background px-2.5 text-sm outline-none placeholder:text-muted-foreground focus:ring-2 focus:ring-ring disabled:opacity-50',
        touch && 'pointer-coarse:min-h-11',
      )}
    />
  );
}
/** `prose` is for what people write to each other; the default is for values and JSON. */
export function Textarea({
  prose = false,
  ...props
}: React.TextareaHTMLAttributes<HTMLTextAreaElement> & { prose?: boolean }) {
  return (
    <textarea
      {...props}
      className={cn(
        'w-full rounded-md border border-input bg-background p-2.5 text-sm outline-none placeholder:text-muted-foreground focus:ring-2 focus:ring-ring',
        prose ? 'min-h-20 resize-y' : 'min-h-28 font-mono',
      )}
    />
  );
}
export function Stack({
  children,
  gap = 'default',
}: {
  children: ReactNode;
  gap?: 'default' | 'small';
}) {
  return <div className={cn('flex flex-col', gap === 'small' ? 'gap-2' : 'gap-3')}>{children}</div>;
}
/** Items side by side; `nowrap` keeps them on one line, inputs taking the room. */
export function Row({ children, nowrap = false }: { children: ReactNode; nowrap?: boolean }) {
  return (
    <div className={cn('flex min-w-0 items-center', nowrap ? 'gap-1' : 'flex-wrap gap-2')}>
      {children}
    </div>
  );
}

/** Actions for one decision. Stack long choices when the containing panel is narrow. */
export function ActionGroup({
  children,
  label,
  stack = false,
  className,
}: {
  children: ReactNode;
  label?: string;
  stack?: boolean;
  className?: string;
}) {
  const Group = label ? 'fieldset' : 'div';
  return (
    <div className={cn('min-w-0 has-[>div:empty]:hidden', stack && '@container/actions')}>
      <Group
        className={cn(
          'flex min-w-0 flex-wrap items-center gap-2 [&>button]:h-auto [&>button]:min-h-8 [&>button]:max-w-full [&>button]:whitespace-normal [&>button]:py-1.5 [&>button]:wrap-anywhere [&>button]:pointer-coarse:min-h-11',
          stack && '@max-[17rem]/actions:flex-col @max-[17rem]/actions:items-stretch',
          className,
        )}
      >
        {label ? <legend className="sr-only">{label}</legend> : null}
        {children}
      </Group>
    </div>
  );
}
/** Two equal columns, for the parts of one value (first and last name). */
export function Columns({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-2 gap-2">{children}</div>;
}
/** Holds a short control at a fixed width in a `Row`: `xs` for a code, `sm` for a label. */
export function Fixed({ size, children }: { size: 'xs' | 'sm'; children: ReactNode }) {
  return <div className={cn('shrink-0', size === 'xs' ? 'w-14' : 'w-28')}>{children}</div>;
}
/** A control under its name. `quiet` for the small parts of one value (city, amount). */
export function Label({
  children,
  htmlFor,
  quiet = false,
}: {
  children: ReactNode;
  htmlFor?: string;
  quiet?: boolean;
}) {
  return (
    <label
      htmlFor={htmlFor}
      className={cn(
        'flex min-w-0 flex-col',
        quiet
          ? 'gap-1 text-xs font-medium text-muted-foreground [&>*]:text-foreground'
          : 'gap-1.5 text-sm font-medium',
      )}
    >
      {children}
    </label>
  );
}
/** Text cut to one line with an ellipsis, inside a button or row. */
export function Truncate({ children }: { children: ReactNode }) {
  return (
    <span dir="auto" className="min-w-0 truncate">
      {children}
    </span>
  );
}
export function Muted({ children, small = false }: { children: ReactNode; small?: boolean }) {
  return (
    <span className={cn('text-muted-foreground', small ? 'text-xs' : 'text-sm')}>{children}</span>
  );
}
/** A full-width button with an optional status frame and pointer label. */
export function BadgedButton({
  badge,
  ...props
}: Pick<
  ComponentProps<typeof Button>,
  'children' | 'disabled' | 'onClick' | 'variant' | 'touch'
> & {
  badge?: string;
}) {
  const label = useRef<HTMLSpanElement>(null);

  function showLabel(event: PointerEvent<HTMLButtonElement>) {
    if (!label.current || event.pointerType === 'touch') return;
    const { offsetWidth, offsetHeight, style } = label.current;
    const left = Math.max(
      6,
      Math.min(event.clientX - offsetWidth / 2, window.innerWidth - offsetWidth - 6),
    );
    const top = Math.max(6, event.clientY - offsetHeight - 11);
    style.left = `${left}px`;
    style.top = `${top}px`;
    style.visibility = 'visible';
  }

  function hideLabel() {
    if (label.current) label.current.style.visibility = 'hidden';
  }

  return (
    <div className={badge ? 'rounded-md outline outline-offset-4 outline-warning' : undefined}>
      <Button
        {...props}
        className="flex w-full"
        aria-description={badge}
        onPointerMove={badge ? showLabel : undefined}
        onPointerLeave={badge ? hideLabel : undefined}
        onPointerCancel={badge ? hideLabel : undefined}
      />
      {badge ? (
        <span
          ref={label}
          aria-hidden="true"
          className="pointer-events-none invisible fixed z-50 rounded-md border border-warning bg-popover px-2 py-0.5 text-[10px] leading-3 font-semibold whitespace-nowrap text-warning"
        >
          {badge}
        </span>
      ) : null}
    </div>
  );
}
/**
 * A message in the page. An error or a warning gets a frame; anything else,
 * such as a wait or a saved change, is a plain line, so frames keep their
 * meaning. With `onDismiss`, a close button sits at its end.
 */
export function Notice({
  children,
  error = false,
  warning = false,
  announce = true,
  onDismiss,
  dismissLabel,
}: {
  children: ReactNode;
  error?: boolean;
  /** A caution, or something that needs a person: a change to existing data, a lost connection. */
  warning?: boolean;
  /** False for a note that is part of the page, not news: it is not a live region. */
  announce?: boolean;
  onDismiss?: () => void;
  dismissLabel?: string;
}) {
  const { i18n } = useLingui();
  const dismiss = dismissLabel ?? i18n._(commonMessages.dismiss);
  return (
    <div
      role={error ? 'alert' : announce ? 'status' : undefined}
      className={cn(
        'flex items-start gap-2 text-sm',
        (error || warning) && 'rounded-lg border px-3 py-2.5',
        error
          ? 'border-destructive/30 text-destructive'
          : warning
            ? 'border-warning/40 bg-warning/10 text-warning'
            : 'text-muted-foreground',
      )}
    >
      {warning ? <TriangleAlert size={15} aria-hidden className="mt-0.5 shrink-0" /> : null}
      <div className="min-w-0 flex-1">{children}</div>
      {onDismiss ? (
        <Button
          variant="ghost"
          size="iconSmall"
          aria-label={dismiss}
          onClick={onDismiss}
          className="-my-0.5 size-6 shrink-0 pointer-coarse:size-8"
        >
          <X size={14} />
        </Button>
      ) : null}
    </div>
  );
}
/** A wait the whole page is in, such as the first load: the mark turning, and what is happening in words. */
export function Loading({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="flex items-center gap-3 text-sm text-muted-foreground">
      <LogoMark mood="working" size={32} />
      <span>{children}</span>
    </div>
  );
}
/**
 * The app starting: only the mark, turning in the middle of the page.
 * index.html shows the same before the scripts load, and each splash turns in
 * step with the one before, so the wait reads as one motion.
 */
export function Splash({ label }: { label: string }) {
  const [phase] = useState(() => `${-(performance.now() % CYCLE.working.ms)}ms`);
  return (
    <div
      role="status"
      className="retainer-splash"
      style={{ '--splash-phase': phase } as CSSProperties}
    >
      <LogoMark mood="working" size={40} label={label} />
    </div>
  );
}
/**
 * One control in a form: its name, an optional hint beside it and an error
 * under it. Not a `<label>`, because some inputs hold several controls that
 * carry their own accessible names.
 */
export function FormField({
  label,
  apiName,
  descriptionLine,
  note,
  hint,
  error,
  errorId,
  className,
  ref,
  children,
}: {
  label: string;
  /** Agent view: the API name, shown beside the label. */
  apiName?: string;
  /** Agent view: the description, as a muted line under the label. */
  descriptionLine?: string | undefined;
  /** A word or two always in view, such as Required. */
  note?: string;
  /** Guidance behind an info button. */
  hint?: string;
  error?: string;
  errorId?: string;
  className?: string;
  ref?: Ref<HTMLDivElement>;
  children: ReactNode;
}) {
  return (
    <div ref={ref} className={cn('flex flex-col gap-1.5', className)}>
      <div className="flex flex-wrap items-baseline gap-x-2 text-sm font-medium">
        <span className="min-w-0 wrap-anywhere">
          {label}
          {apiName ? <ApiName>{apiName}</ApiName> : null}
        </span>
        {note ? <span className="text-xs font-normal text-muted-foreground">{note}</span> : null}
        {hint ? (
          <span className="-ms-2 self-center">
            <InfoHint label={label}>{hint}</InfoHint>
          </span>
        ) : null}
      </div>
      <DescriptionLine className="-mt-1">{descriptionLine}</DescriptionLine>
      {children}
      {error ? (
        <span id={errorId} className="text-xs font-normal text-destructive">
          {error}
        </span>
      ) : null}
    </div>
  );
}

const CRUMB =
  'hidden max-w-48 truncate text-muted-foreground first-letter:uppercase sm:inline-block';

/**
 * In Agent view, a note at the end of every page header that
 * the page shows more than usual, with a way straight back to Standard.
 */
function ViewBadge() {
  const view = useContext(ViewContext);
  const { i18n } = useLingui();
  if (!isAgentView(view.level)) return null;
  const label = i18n._(VIEW_NAMES[view.level]);
  const back = i18n._(msg`Back to Standard view`);
  const leave = i18n._(msg`Leave Agent view`);
  return (
    <span className="ms-auto flex h-6 shrink-0 items-center gap-0.5 rounded-full bg-selection ps-2.5 pe-0.5 text-xs font-medium text-selection-foreground">
      {label}
      <ActionTooltip label={back}>
        <button
          type="button"
          aria-label={leave}
          data-view-level-control=""
          onClick={() => view.set('off')}
          className="flex size-5 items-center justify-center rounded-full hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:size-8"
        >
          <X size={12} aria-hidden />
        </button>
      </ActionTooltip>
    </span>
  );
}

/**
 * A screen: a slim top bar, then the content. Its name shows once. A page
 * that belongs to another (`eyebrowLink` or `breadcrumbs`) has the way back in
 * the bar and its name, in full, above the content with its status and
 * actions. Any other page has its name in the bar and nothing repeats it.
 * `layout="fill"` gives the content the rest of the viewport with no padding,
 * for grids that scroll on their own. Record pages also keep the identity and
 * next appointment in that same header, above the two scrolling columns.
 */
export function Page({
  breadcrumbs,
  dir,
  lang,
  eyebrow,
  eyebrowLink,
  onEyebrow,
  title,
  icon,
  avatar,
  apiName,
  description,
  hint,
  actions,
  titleActions,
  layout = 'default',
  bareOnPhone = false,
  children,
}: {
  /** The pages this one belongs to, in place of `eyebrow`. */
  breadcrumbs?: ReactNode;
  /** Controls beside the page's title, such as Pause and a menu. */
  titleActions?: ReactNode;
  dir?: 'ltr' | 'rtl';
  lang?: string;
  eyebrow?: string;
  /** Where the eyebrow crumb leads; without it the crumb is plain text. */
  eyebrowLink?: LinkProps;
  /** Follows the eyebrow crumb instead of its link, such as going back to the list. */
  onEyebrow?: () => void;
  title: ReactNode;
  icon?: ReactNode;
  avatar?: ReactNode;
  /** Agent view: the API name, shown beside the title. */
  apiName?: string;
  actions?: ReactNode;
  /** Guidance about the page, behind an info button beside its title. */
  hint?: string | undefined;
  /** Leaves out the top bar on a phone, for a screen that has its own way back. */
  bareOnPhone?: boolean;
  children: ReactNode;
} & (
  | {
      layout?: 'default' | 'record';
      /** What people need in view, such as a status. */
      description?: ReactNode;
    }
  | { layout: 'fill'; description?: never }
)) {
  const hasNavigation = useContext(NavigationContext);
  const { i18n } = useLingui();
  const crumbLink = eyebrowLink && {
    ...eyebrowLink,
    onClick: (event: MouseEvent<HTMLAnchorElement>) => followEyebrow(event, onEyebrow),
  };
  const openNavigation = i18n._(msg`Open navigation`);
  const fill = layout !== 'default';
  const record = layout === 'record';
  const parent = !fill && Boolean(breadcrumbs || eyebrowLink);
  return (
    <section
      dir={dir}
      lang={lang}
      className={cn(
        'flex flex-col',
        record && '@container/record [--profile-width:clamp(22.5rem,36cqw,27rem)]',
        fill ? 'h-[var(--page-height,100dvh)]' : 'min-h-[var(--page-height,100dvh)]',
      )}
    >
      <header
        className={cn(
          'sticky top-0 z-30 flex shrink-0 items-center gap-2 border-b border-border bg-background/85 px-3 backdrop-blur md:px-5 md:before:pointer-events-none md:before:absolute md:before:inset-y-0 md:before:start-0 md:before:w-px md:before:bg-background',
          record ? 'min-h-16 flex-wrap gap-y-0 py-2 @[46rem]/record:flex-nowrap' : 'h-12',
          bareOnPhone && 'max-md:hidden',
        )}
      >
        {hasNavigation ? (
          <DialogPrimitive.Trigger asChild>
            <Button
              variant="ghost"
              size="icon"
              aria-label={openNavigation}
              data-navigation-trigger=""
              data-view-level-control=""
              className="-ms-1 size-11 shrink-0 md:hidden"
            >
              <Menu size={16} />
            </Button>
          </DialogPrimitive.Trigger>
        ) : null}
        <div
          className={cn(
            'flex min-w-0 flex-1 items-center gap-1.5 text-sm',
            record && '@max-[46rem]/record:contents',
          )}
        >
          {record ? (
            <div className="contents min-w-0 flex-1 @[46rem]/record:flex @[46rem]/record:items-center">
              <div className="flex min-w-0 items-center gap-2.5 @max-[46rem]/record:flex-1 @[46rem]/record:w-[var(--profile-width)] @[46rem]/record:shrink-0 @[46rem]/record:pe-10">
                <span className="hidden @[46rem]/record:flex [&>span]:size-9 [&>span]:text-sm">
                  {avatar}
                </span>
                <div className="min-w-0">
                  <h1
                    className="line-clamp-2 text-base font-semibold [overflow-wrap:anywhere]"
                    title={typeof title === 'string' ? title : undefined}
                  >
                    <bdi>{title}</bdi>
                  </h1>
                  {crumbLink ? (
                    <Link
                      {...crumbLink}
                      className="inline-flex items-center gap-0.5 text-xs text-muted-foreground hover:text-foreground hover:underline pointer-coarse:min-h-8"
                    >
                      <ChevronLeft size={12} aria-hidden className="shrink-0 rtl:rotate-180" />
                      <bdi>{eyebrow}</bdi>
                    </Link>
                  ) : null}
                </div>
              </div>
              <div className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere] @max-[46rem]/record:order-last @max-[46rem]/record:basis-full @max-[46rem]/record:pt-1 @[46rem]/record:flex-1 @[46rem]/record:text-sm @[46rem]/record:text-secondary-foreground">
                {description}
              </div>
            </div>
          ) : parent ? (
            (breadcrumbs ??
            (crumbLink ? (
              <Link
                {...crumbLink}
                className="inline-flex min-w-0 items-center gap-1 rounded-sm text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
              >
                <ChevronLeft size={14} aria-hidden className="shrink-0 rtl:rotate-180" />
                <bdi className="truncate first-letter:uppercase">{eyebrow}</bdi>
              </Link>
            ) : null))
          ) : (
            <>
              {eyebrow ? (
                <>
                  {crumbLink ? (
                    <Link
                      {...crumbLink}
                      className={cn(
                        CRUMB,
                        'rounded-sm hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      )}
                    >
                      <bdi>{eyebrow}</bdi>
                    </Link>
                  ) : (
                    <span className={CRUMB}>
                      <bdi>{eyebrow}</bdi>
                    </span>
                  )}
                  <ChevronRight
                    size={14}
                    aria-hidden
                    className="hidden shrink-0 text-muted-foreground/60 rtl:rotate-180 sm:inline"
                  />
                </>
              ) : null}
              {icon}
              <WithHint label={typeof title === 'string' ? title : ''} hint={hint}>
                <h1 className="truncate text-base font-semibold">{title}</h1>
              </WithHint>
            </>
          )}
          {apiName ? <ApiName>{apiName}</ApiName> : null}
        </div>
        <ViewBadge />
        {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
      </header>
      {fill ? (
        <div className="flex min-h-0 flex-1 flex-col">{children}</div>
      ) : (
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-5 px-4 py-6 md:px-8 md:py-8">
          {parent || avatar || description || titleActions ? (
            <div className="flex min-w-0 items-start gap-3">
              {avatar}
              <div className="min-w-0 flex-1">
                {parent ? (
                  <WithHint label={typeof title === 'string' ? title : ''} hint={hint}>
                    <h1 className="text-xl font-semibold tracking-tight [overflow-wrap:anywhere]">
                      {title}
                    </h1>
                  </WithHint>
                ) : null}
                {description ? (
                  <div className="mt-1 max-w-2xl text-sm text-secondary-foreground">
                    {description}
                  </div>
                ) : null}
              </div>
              {titleActions ? (
                <div className="flex shrink-0 items-center gap-1">{titleActions}</div>
              ) : null}
            </div>
          ) : null}
          {children}
        </div>
      )}
    </section>
  );
}
/** Padded area inside a `fill` page, for notices and empty states. */
export function Inset({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-3 p-3 md:px-5">{children}</div>;
}
export function Panel({
  title,
  hint,
  children,
}: {
  title?: string;
  /** Guidance behind an info button beside the title. */
  hint?: string;
  children: ReactNode;
}) {
  return (
    <section className="rounded-lg border border-border bg-card">
      {title ? (
        <div className="border-b border-border px-4 py-2.5">
          <WithHint label={title} hint={hint}>
            <h2 className="text-sm font-medium">{title}</h2>
          </WithHint>
        </div>
      ) : null}
      <div className="p-4">{children}</div>
    </section>
  );
}
/**
 * A list with nothing in it: one line, and the button that starts the thing if
 * this person may and the page's top bar does not already have it. Word it
 * "No pages yet", or "No matching pages" when a search or filter hides them. A
 * list that failed to load is an error, never this.
 */
export function Empty({
  title,
  description,
  action,
}: {
  title: ReactNode;
  /** Only what a person needs to get started; it follows the title on the same line. */
  description?: string | undefined;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2 text-sm text-muted-foreground">
      <p className="min-w-0 max-w-prose [overflow-wrap:anywhere]">
        {title}
        {description ? <>. {description}</> : null}
      </p>
      {action}
    </div>
  );
}
/**
 * Tabs scroll sideways by default, keeping the current one in view. Use
 * `wrap` when every tab should remain visible on narrow screens. `sticky` keeps
 * the row on screen while what is under it scrolls; `--sticky-top` is the height
 * of what it sticks under (the page's header, unless a `Sheet` says otherwise).
 * A tab's `hint` says in plain words what it holds: an info button beside the
 * tabs shows the current tab's, in view however far they scroll.
 */
export function Tabs({
  items,
  value,
  onChange,
  sticky = false,
  wrap = false,
  wrapLabels = false,
  label,
  focusCurrent = false,
  hintLabel,
}: {
  items: { value: string; label: string; count?: number; hint?: string }[];
  value: string;
  onChange: (v: string) => void;
  sticky?: boolean;
  wrap?: boolean;
  wrapLabels?: boolean;
  label?: string;
  focusCurrent?: boolean;
  hintLabel?: string;
}) {
  const { i18n } = useLingui();
  const sectionsLabel = label ?? i18n._(msg`Sections`);
  const row = useRef<HTMLElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the current tab, read from the DOM, is what changed.
  useLayoutEffect(() => {
    const nav = row.current;
    const current = nav?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!nav || !current) return;
    if (focusCurrent) current.focus({ preventScroll: true });
    const bounds = nav.getBoundingClientRect();
    const selected = current.getBoundingClientRect();
    if (selected.left < bounds.left) nav.scrollLeft += selected.left - bounds.left;
    else if (selected.right > bounds.right) nav.scrollLeft += selected.right - bounds.right;
  }, [value, focusCurrent, i18n.locale]);
  const current = items.find((i) => i.value === value);
  return (
    <div
      className={cn(
        'flex items-center border-b border-border',
        sticky && 'sticky top-[var(--sticky-top,3rem)] z-20 bg-background',
      )}
    >
      <nav
        ref={row}
        aria-label={sectionsLabel}
        className={cn(
          'flex min-w-0 flex-1 gap-1',
          wrap ? 'flex-wrap' : 'overflow-x-auto overflow-y-hidden [scrollbar-width:none]',
        )}
      >
        {items.map((i) => (
          <button
            type="button"
            key={i.value}
            aria-current={value === i.value ? 'page' : undefined}
            onClick={() => onChange(i.value)}
            className={cn(
              'flex items-center gap-2 border-b-2 px-2.5 py-2 text-sm font-medium pointer-coarse:min-h-11 focus-visible:-outline-offset-2',
              wrapLabels
                ? 'sm:shrink-0 max-sm:min-w-0 max-sm:flex-1 max-sm:justify-center max-sm:px-1 max-sm:py-1 max-sm:text-center max-sm:text-xs pointer-coarse:min-h-11'
                : 'shrink-0',
              wrap && 'max-[360px]:px-2 pointer-coarse:min-h-11',
              value === i.value
                ? 'border-accent'
                : 'border-transparent text-muted-foreground hover:text-foreground',
            )}
          >
            {i.label}
            {i.count !== undefined ? <Badge>{i.count}</Badge> : null}
          </button>
        ))}
      </nav>
      {current?.hint ? (
        <span className="ps-2 pe-1">
          <InfoHint label={current.label} accessibleLabel={hintLabel}>
            {current.hint}
          </InfoHint>
        </span>
      ) : null}
    </div>
  );
}
/** Marks a page opened from a list row with that list's place in history. */
const listOrigin = (prev: HistoryState & { __TSR_index?: number }) => ({
  fromList: prev.__TSR_index,
});

/** A record's or event's own page, opened from a list row: its crumb can go back to the list. */
export function recordPage(id: string, event: boolean) {
  return event
    ? ({ to: '/e/$id', params: { id }, state: listOrigin } as const)
    : ({ to: '/r/$id', params: { id }, state: listOrigin } as const);
}

/**
 * On a page a list row opened, goes back to that list as it was (its view,
 * filters, scroll and focus), past any tabs opened on the page since.
 */
export function useListReturn(): (() => void) | undefined {
  const router = useRouter();
  const steps = useLocation({
    select: ({ state }) =>
      typeof state.fromList === 'number' ? state.__TSR_index - state.fromList : 0,
  });
  return steps > 0 ? () => router.history.go(-steps) : undefined;
}

/** Follows the crumb's own action on a plain click; ⌘, Ctrl, Shift or a middle click keep the link. */
function followEyebrow(event: MouseEvent<HTMLAnchorElement>, onEyebrow?: () => void) {
  const modified =
    event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
  if (!onEyebrow || modified) return;
  event.preventDefault();
  onEyebrow();
}

type RecordLinkProps = {
  id: string;
  /** Opens the record in the current list's sheet (`?record=`); on a phone, its page. */
  inSheet?: boolean;
  /** An event: its page is `/e/$id`. */
  event?: boolean;
  avatar?: ReactNode;
  /** Adds hover buttons for the sheet and the full page. */
  openIcons?: boolean;
  /** Show the full name over multiple lines instead of truncating. */
  wrap?: boolean;
  children: ReactNode;
};

function recordLinkLook({ avatar, wrap = false, children }: RecordLinkProps) {
  const textClassName = wrap ? 'whitespace-normal [overflow-wrap:anywhere]' : 'truncate';
  return {
    className: cn(
      'inline-flex min-w-0 max-w-full items-center gap-1.5 font-medium',
      avatar ? 'group/record' : textClassName,
      !avatar && 'hover:underline',
    ),
    content: avatar ? (
      <>
        {avatar}
        <span className={cn('min-w-0 group-hover/record:underline', textClassName)}>
          {children}
        </span>
      </>
    ) : (
      children
    ),
  };
}

/** Links to the record page, or from a list row, opens it there (see `inSheet`). */
export function RecordLink(props: RecordLinkProps) {
  if (props.inSheet || props.openIcons) return <ListRecordLink {...props} />;
  const { className, content } = recordLinkLook(props);
  return (
    <Link to="/r/$id" params={{ id: props.id }} className={className}>
      {content}
    </Link>
  );
}

/** A list row's record link: the sheet where there is room, else the page; optional open icons. */
function ListRecordLink(props: RecordLinkProps) {
  const { id, inSheet = false, event = false, openIcons = false } = props;
  const { t } = useLingui();
  const phone = usePhoneLayout();
  const sheet = inSheet && !phone;
  const { className, content } = recordLinkLook(props);
  const page = recordPage(id, event);
  const isOpen = useSearch({ strict: false, select: (search) => search.record === id }) && sheet;
  const sheetLink = (record?: string) =>
    ({ to: '.', search: (prev: Record<string, unknown>) => ({ ...prev, record }) }) as const;
  const toggleLabel = isOpen ? t`Close side panel` : t`Open in side panel`;
  const ToggleIcon = isOpen ? PanelRightClose : PanelRightOpen;
  // The marker returns focus to the row, even when it opened the page.
  const link = (
    <Link
      {...(sheet ? sheetLink(id) : page)}
      data-record-sheet-trigger={inSheet ? id : undefined}
      className={className}
    >
      {content}
    </Link>
  );
  if (!openIcons) return link;
  // Shown on row hover. Pointer shortcuts only: the row keeps one tab stop, and its menu opens the page in a new tab.
  return (
    <span className="group/open flex w-full min-w-0 items-center gap-1">
      {link}
      <span className="ms-auto flex shrink-0 items-center pointer-fine:opacity-0 group-hover:opacity-100 group-focus-within/open:opacity-100">
        {sheet && (
          <Button
            asChild
            variant="ghost"
            size="iconSmall"
            touch
            tooltip={toggleLabel}
            className="text-muted-foreground"
          >
            <Link
              {...sheetLink(isOpen ? undefined : id)}
              tabIndex={-1}
              aria-label={toggleLabel}
              // Leaves focus in the sheet, which hands it to the row's link once closed.
              onMouseDown={(event) => event.preventDefault()}
            >
              <ToggleIcon size={14} aria-hidden className="rtl:-scale-x-100" />
            </Link>
          </Button>
        )}
        <Button
          asChild
          variant="ghost"
          size="iconSmall"
          touch
          tooltip={t`Open full page`}
          className="text-muted-foreground"
        >
          <Link {...page} tabIndex={-1} aria-label={t`Open full page`}>
            <Maximize2 size={13} aria-hidden />
          </Link>
        </Button>
      </span>
    </span>
  );
}
/** Links to the event page. `title` for a row's own name, styled as a record's link is. */
export function EventLink({
  id,
  title = false,
  children,
}: {
  id: string;
  title?: boolean;
  children: ReactNode;
}) {
  return (
    <Link
      to="/e/$id"
      params={{ id }}
      className={
        title
          ? 'min-w-0 font-medium [overflow-wrap:anywhere] hover:underline'
          : 'text-sm text-muted-foreground underline decoration-dotted underline-offset-4 hover:text-foreground'
      }
    >
      {children}
    </Link>
  );
}
export function ReviewLink({ id, children }: { id: string; children: ReactNode }) {
  return (
    <Link to="/review" search={{ assertion: id }} className="text-xs text-warning underline">
      {children}
    </Link>
  );
}
export function ObjectLink({
  object,
  filter,
  children,
}: {
  object: string;
  filter?: string;
  children: ReactNode;
}) {
  return (
    <Link
      to="/o/$object"
      params={{ object }}
      search={{ filter }}
      className="text-sm text-muted-foreground hover:underline"
    >
      {children}
    </Link>
  );
}
export function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  const safe = /^https?:\/\//i.test(href);
  return safe ? (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1 hover:underline"
    >
      {children}
      <ArrowUpRight size={12} />
    </a>
  ) : (
    <span>{children}</span>
  );
}
export { Tooltip, WithHint };
export function Sourced({ children }: { children: ReactNode }) {
  return <span className="underline decoration-dotted underline-offset-4">{children}</span>;
}
export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  hint,
  layout = 'default',
  icon,
  closeDisabled,
  showClose = true,
  closeLabel,
  onEscapeKeyDown,
  onOpenAutoFocus,
  onCloseAutoFocus,
  children,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  title: string;
  /** What the person must know before acting, such as a consequence. */
  description?: ReactNode;
  /**
   * Guidance behind an info button beside the title. Only for a dialog that
   * focuses a field when it opens, or the button would take the focus.
   */
  hint?: string | undefined;
  layout?: 'default' | 'compact' | 'composer' | 'reference';
  icon?: ReactNode;
  closeDisabled?: boolean;
  showClose?: boolean;
  closeLabel?: string;
  onEscapeKeyDown?: ComponentProps<typeof DialogPrimitive.Content>['onEscapeKeyDown'];
  onOpenAutoFocus?: ComponentProps<typeof DialogPrimitive.Content>['onOpenAutoFocus'];
  onCloseAutoFocus?: ComponentProps<typeof DialogPrimitive.Content>['onCloseAutoFocus'];
  children: ReactNode;
}) {
  const { i18n } = useLingui();
  const close = closeLabel ?? i18n._(commonMessages.close);
  const composer = layout === 'composer';
  const onViewShortcut = useEditorViewShortcut();
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-40 bg-overlay backdrop-blur-xs" />
        <DialogPrimitive.Content
          onKeyDownCapture={onViewShortcut}
          onEscapeKeyDown={(event) => {
            if (composing(event) || closeDisabled || event.repeat) event.preventDefault();
            else onEscapeKeyDown?.(event);
          }}
          onOpenAutoFocus={onOpenAutoFocus}
          onCloseAutoFocus={onCloseAutoFocus}
          className={cn(
            'fixed left-1/2 top-1/2 z-50 flex -translate-x-1/2 -translate-y-1/2 flex-col border border-border shadow-xl',
            composer
              ? 'max-h-[calc(100dvh-1.5rem)] w-[min(calc(100%-1.5rem),43rem)] overflow-hidden rounded-2xl bg-card sm:rounded-[1.25rem]'
              : 'max-h-[85vh] w-[min(94vw,42rem)] gap-4 overflow-auto rounded-lg bg-background p-5',
            layout === 'compact' && 'max-w-sm',
            layout === 'reference' && 'max-h-[85dvh] max-w-lg gap-3 overflow-hidden rounded-xl',
          )}
        >
          <WithHint label={title} hint={hint} className="pe-10">
            <DialogPrimitive.Title
              className={cn(
                composer
                  ? 'flex shrink-0 items-center gap-2.5 pt-4 pb-2 pe-16 ps-5 text-sm font-medium text-muted-foreground wrap-anywhere sm:pt-5 sm:ps-7'
                  : 'text-base font-semibold wrap-anywhere',
                !composer && !hint && 'pe-10',
                layout === 'reference' && 'flex shrink-0 items-center gap-2',
              )}
            >
              {icon}
              {title}
            </DialogPrimitive.Title>
          </WithHint>
          <DialogPrimitive.Description
            className={description ? 'text-sm text-muted-foreground' : 'sr-only'}
          >
            {description ?? hint ?? title}
          </DialogPrimitive.Description>
          {showClose ? (
            <DialogPrimitive.Close asChild>
              <Button
                size="icon"
                variant="ghost"
                aria-label={close}
                shortcut={closeDisabled ? null : DISMISS_SHORTCUT}
                disabled={closeDisabled}
                touch
                className={cn('absolute end-2 top-2', composer && 'size-9 sm:end-4 sm:top-3')}
              >
                <X size={16} />
              </Button>
            </DialogPrimitive.Close>
          ) : null}
          {children}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
/** A small static table inside a page. Record lists use `DataGrid`. */
export function Table({
  label,
  headers,
  children,
  stackOnMobile = false,
}: {
  label?: string;
  headers: { label: string; align?: 'center' }[];
  children: ReactNode;
  stackOnMobile?: boolean;
}) {
  return (
    <section
      aria-label={label}
      tabIndex={label ? 0 : undefined}
      className={cn(
        'overflow-auto rounded-lg border border-border focus-visible:outline-2 focus-visible:outline-ring',
        stackOnMobile && '@container/settings-table',
      )}
    >
      <table
        className={cn(
          'w-full border-separate border-spacing-0 text-sm',
          stackOnMobile &&
            '@max-[36rem]/settings-table:block @max-[36rem]/settings-table:[&_thead]:hidden @max-[36rem]/settings-table:[&_tbody]:block @max-[36rem]/settings-table:[&_tbody>tr]:grid @max-[36rem]/settings-table:[&_tbody>tr]:grid-cols-2 @max-[36rem]/settings-table:[&_tbody>tr]:gap-x-2 @max-[36rem]/settings-table:[&_tbody>tr]:border-b @max-[36rem]/settings-table:[&_tbody>tr]:border-border @max-[36rem]/settings-table:[&_tbody>tr:last-child]:border-0 @max-[36rem]/settings-table:[&_td]:static @max-[36rem]/settings-table:[&_td]:min-w-0 @max-[36rem]/settings-table:[&_td]:max-w-none @max-[36rem]/settings-table:[&_td]:border-0 @max-[36rem]/settings-table:[&_td:first-child]:col-span-2 @max-[36rem]/settings-table:[&_td:last-child]:col-span-2 @max-[36rem]/settings-table:[&_td:empty]:hidden @max-[36rem]/settings-table:[&_td]:wrap-anywhere',
        )}
      >
        <thead className="text-start text-xs text-muted-foreground">
          <tr>
            {headers.map((h, i) => (
              <th
                key={h.label}
                scope="col"
                className={cn(
                  'h-9 whitespace-nowrap border-b border-border bg-muted/50 px-3 font-medium',
                  i === 0 && 'sticky start-0 z-10 bg-muted',
                  h.align === 'center' ? 'text-center' : 'text-start',
                )}
              >
                {h.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="[&>tr:last-child>td]:border-b-0">{children}</tbody>
      </table>
    </section>
  );
}
/**
 * A table row. With `onOpen`, a plain click anywhere on the row opens it
 * (controls inside keep their own clicks); `selected` keeps it highlighted.
 */
export function Tr({
  children,
  onOpen,
  selected = false,
  onClick,
  ...props
}: HTMLAttributes<HTMLTableRowElement> & { onOpen?: () => void; selected?: boolean }) {
  return (
    <tr
      {...props}
      data-selected={selected || undefined}
      onClick={(e) => {
        onClick?.(e);
        if (onOpen && isPlainClick(e)) onOpen();
      }}
      className={cn('group', onOpen && 'cursor-pointer')}
    >
      {children}
    </tr>
  );
}
export function Td({
  children,
  mobileLabel,
  first = false,
  align = 'left',
}: {
  children: ReactNode;
  mobileLabel?: string;
  first?: boolean;
  align?: 'left' | 'center';
}) {
  return (
    <td
      className={cn(
        'max-w-72 border-b border-border px-3 py-2 align-top',
        first && 'sticky start-0 bg-card font-medium',
        ROW_STATE,
        align === 'center' && 'text-center',
      )}
    >
      {mobileLabel ? (
        <span className="mb-1 hidden text-xs text-muted-foreground @max-[36rem]/settings-table:block">
          {mobileLabel}
        </span>
      ) : null}
      {children}
    </td>
  );
}
export {
  Board,
  BoardCard,
  BoardColumn,
  type CardField,
  CardPreview,
  ColumnNote,
} from './board.js';
export {
  CalendarDay,
  CalendarEntry,
  CalendarHeader,
  calendarEntryLabel,
  EntryPreview,
  MonthGrid,
  MoreEntries,
} from './calendar.js';
export {
  ChatBlank,
  ChatFilters,
  ChatFoot,
  ChatGhosts,
  ChatHead,
  ChatMessage,
  ChatNote,
  ChatRow,
  ChatRows,
  ChatSearch,
  ChatSplit,
  ChatTools,
  ContactAvatar,
  NewChats,
  ReachEnd,
} from './chats.js';
export { Checkbox, Radio, Switch } from './choice.js';
export { Badge, type BadgeTone, CategoryTag, type Tone } from './core.js';
export {
  CopyableCell,
  DataGrid,
  EditableCell,
  FilterChip,
  GridFooter,
  type GridSelection,
} from './data-grid.js';
export {
  DiagramDashedKey,
  type DiagramEdge,
  type DiagramEnd,
  DiagramKey,
  type DiagramNode,
} from './diagram-parts.js';
export { DragArea } from './drag.js';
export {
  Entry,
  EntryDay,
  EntryIcon,
  EntryList,
  EntryLoading,
  EntryQuote,
  EntryText,
  EntryTime,
  LoadMore,
  RelativeTime,
  relativeTime,
} from './entry.js';
export { type FitItem, FitList, fitCount } from './fit-list.js';
export { ColorDot, IdentityTag, MemberAvatar, ObjectIcon, RecordAvatar } from './identity.js';
export {
  ApiName,
  CardGrid,
  Check,
  Code,
  CodeBlock,
  CopyButton,
  copyText,
  DescriptionLine,
  Disclosure,
  EntityHeader,
  JsonBlock,
  NavItem,
  NavList,
  SplitView,
  TextButton,
  Timeline,
  TimelineItem,
} from './layout.js';
export { LogoMark, type LogoMood } from './logo-mark.js';
export {
  Destination,
  FieldMap,
  FieldMapRow,
  MappingCard,
  MappingDisclosure,
  MappingList,
} from './mapping.js';
export { Markdown } from './markdown.js';
export {
  Menu,
  MenuAction,
  MenuChoice,
  MenuChoices,
  MenuHeading,
  MenuLink,
  type MenuOpening,
  MenuSeparator,
  MenuSteps,
  PointMenu,
  type PointMenuOpening,
  type PointMenuStore,
  usePointMenu,
  usePointMenuOpening,
} from './menu.js';
export {
  IconLabel,
  OptionList,
  type PickerOption,
  Segmented,
  SelectMenu,
  toggleValue,
} from './picker.js';
export {
  Form,
  MenuItem,
  MenuLabel,
  MenuList,
  PanelBody,
  PanelFooter,
  PanelHeader,
  Popover,
} from './popover.js';
export { Property, PropertyEditor, PropertyList, Section } from './property.js';
export { SectionNav } from './section-nav.js';
export { Sheet, SheetPresence } from './sheet.js';
export { objectIcon, Shell } from './shell.js';
export { SidePanel, SidePanelLayout, SidePanelToggle } from './side-panel.js';
export { SignInFrame } from './sign-in-frame.js';
export { ItemCard, ItemCards, StepActions, StepFlow, StepHeader } from './steps.js';
