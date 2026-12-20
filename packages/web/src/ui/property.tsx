import { DismissableLayer } from '@radix-ui/react-dismissable-layer';
import {
  createContext,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
  useContext,
  useLayoutEffect,
  useRef,
} from 'react';
import { cn, focusFirst, isPlainClick, PANEL } from './core.js';
import { composing, matchesModifier, submitOnShortcut, useEditorViewShortcut } from './keyboard.js';
import { ApiName, DescriptionLine } from './layout.js';
import { PanelBody } from './popover.js';
import { DescriptionTooltip, InfoHint } from './tooltip.js';

/** A titled group on a record: fields, relations. */
export function Section({
  title,
  hint,
  children,
}: {
  title: string;
  /** Says in plain words where this comes from, behind an info button. */
  hint?: string;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="flex items-center gap-1 text-[11px] font-semibold text-muted-foreground">
        {title}
        {hint ? <InfoHint label={title}>{hint}</InfoHint> : null}
      </h3>
      {children}
    </section>
  );
}

export function PropertyList({ children }: { children: ReactNode }) {
  return <dl className="@container/properties -mx-2 flex flex-col">{children}</dl>;
}

/**
 * One field of a record: label, then value (`children`). With `onEdit`,
 * clicking the value starts editing; `actions` (edit, history) appear on
 * hover or focus. When `editor` is given it replaces the value and takes the
 * row's full width.
 */
export function Property({
  label,
  description,
  apiName,
  descriptionLine,
  actions,
  onEdit,
  editor,
  hidden = false,
  children,
}: {
  label: string;
  description?: string | null;
  /** Developer view: the API name, shown beside the label. */
  apiName?: string;
  /** Agent view: the description, as a muted line under the label. */
  descriptionLine?: string | undefined;
  actions?: ReactNode;
  onEdit?: () => void;
  editor?: ReactNode;
  hidden?: boolean;
  children?: ReactNode;
}) {
  function click(e: ReactMouseEvent) {
    if (onEdit && isPlainClick(e)) onEdit();
  }
  return (
    <div
      className={cn(
        'group/property items-start gap-x-3 rounded-md px-2 py-1',
        hidden ? 'hidden' : 'grid',
        editor
          ? 'grid-cols-1 gap-y-1.5 py-2'
          : 'grid-cols-1 @sm/properties:grid-cols-[minmax(5rem,7rem)_minmax(0,1fr)] @lg/properties:grid-cols-[minmax(6rem,10rem)_minmax(0,1fr)] @[46rem]/record:pointer-fine:grid-cols-[30%_minmax(0,1fr)] @[46rem]/record:pointer-fine:gap-x-1',
      )}
    >
      <dt
        className={cn(
          'text-sm text-secondary-foreground',
          editor
            ? 'truncate'
            : 'px-2 [overflow-wrap:anywhere] @sm/properties:truncate @sm/properties:px-0 @sm/properties:py-1.5 @[46rem]/record:pointer-fine:px-0 @[46rem]/record:pointer-fine:py-1.5 @[46rem]/record:pointer-fine:text-muted-foreground @[46rem]/record:pointer-fine:whitespace-normal',
        )}
      >
        <DescriptionTooltip description={description}>
          <span tabIndex={description?.trim() ? 0 : undefined}>{label}</span>
        </DescriptionTooltip>
        {apiName ? <ApiName>{apiName}</ApiName> : null}
        <DescriptionLine>{descriptionLine}</DescriptionLine>
      </dt>
      <dd className="m-0 min-w-0">
        {editor ?? (
          <div className="flex min-h-8 items-start gap-1">
            {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: a pointer shortcut; the Edit button is the keyboard path. */}
            <div
              onClick={click}
              className={cn(
                'min-w-0 flex-1 rounded-md px-2 py-1.5 text-sm [overflow-wrap:anywhere]',
                onEdit && 'cursor-text hover:bg-hover',
              )}
            >
              {children}
            </div>
            {actions ? (
              <div className="flex shrink-0 items-center py-0.5 transition-opacity pointer-coarse:[&_button]:size-11 md:pointer-fine:opacity-0 md:pointer-fine:focus-within:opacity-100 md:pointer-fine:group-hover/property:opacity-100">
                {actions}
              </div>
            ) : null}
          </div>
        )}
      </dd>
    </div>
  );
}

/** Opening a workspace View control is not a decision to leave or save an editor. */
export function isViewControl(target: EventTarget | null) {
  if (!(target instanceof Element)) return false;
  if (
    target.closest(
      '[data-view-level-control], [data-command-palette], button[aria-label^="Account: "], [role="menu"][aria-label="Account"], button[aria-label="Open navigation"], button[aria-label="Close navigation"], button[aria-label="Leave Developer view"], button[aria-label="Leave Agent view"]',
    )
  )
    return true;
  const button = target.closest('button');
  if (button?.textContent?.trim() === 'Switch to Standard') return true;
  if (!button?.closest('nav[aria-label="Main navigation"]')) return false;
  return [...button.children].some(
    (child) => child.tagName === 'SPAN' && child.textContent === 'Search',
  );
}

export type EditorHandlers = { outside: () => void; cancel: () => void };
/**
 * Given by a layer an editor opens in (a grid cell's popover): the editor
 * keeps what a click outside and Escape mean in this ref, and the layer calls
 * those instead of closing on its own. The layer may get Escape first, since
 * it can be the topmost dismissable layer when both mount together.
 */
export const EditorHostContext = createContext<RefObject<EditorHandlers | null> | null>(null);

/**
 * The editing state of a `Property`: a small form that focuses its first
 * control, saves on Enter in a text box (or ⌘/Ctrl+Enter anywhere in it) and
 * cancels on Escape. A click outside it calls `onOutside`, by default
 * cancelling. It is its own dismissable layer, so Escape reaches it before an
 * enclosing sheet or dialog, wherever focus is inside it.
 *
 * `kind="picker"` is for a list to choose from: no padding, so the search box
 * and options run to the edges. `footer` (at the end) and `footerStart` sit
 * in a bar under the body.
 */
export function PropertyEditor({
  kind = 'form',
  onSave,
  onCancel,
  onOutside,
  footer,
  footerStart,
  busy = false,
  children,
}: {
  kind?: 'form' | 'picker';
  onSave: () => void;
  onCancel: () => void;
  onOutside?: () => void;
  footer?: ReactNode;
  footerStart?: ReactNode;
  busy?: boolean;
  children: ReactNode;
}) {
  const form = useRef<HTMLFormElement>(null);
  const onViewShortcut = useEditorViewShortcut();
  const outside = onOutside ?? onCancel;
  const host = useContext(EditorHostContext);
  // Keep the host's handlers current; drop them when the editor goes.
  useLayoutEffect(() => {
    if (host) host.current = { outside, cancel: onCancel };
  });
  useLayoutEffect(
    () => () => {
      if (host) host.current = null;
    },
    [host],
  );
  useLayoutEffect(() => focusFirst(form.current), []);
  function onKeyDown(e: KeyboardEvent<HTMLFormElement>) {
    if (e.defaultPrevented || composing(e.nativeEvent)) return;
    // React bubbles keys from portals (a picker opened inside) through here.
    if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
    submitOnShortcut(e, 's');
    if (e.key !== 'Enter') return;
    const inTextBox =
      e.target instanceof HTMLInputElement && !['checkbox', 'radio'].includes(e.target.type);
    const modifier = matchesModifier(e.nativeEvent, 'Enter');
    if (modifier || (inTextBox && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey)) {
      e.preventDefault();
      if (!busy && !e.repeat) onSave();
    }
  }
  return (
    <DismissableLayer
      asChild
      onEscapeKeyDown={(event) => {
        if (composing(event) || busy || event.repeat) event.preventDefault();
        else onCancel();
      }}
      onPointerDownOutside={
        host
          ? undefined
          : (event) => {
              if (isViewControl(event.detail.originalEvent.target)) event.preventDefault();
              else outside();
            }
      }
    >
      <form
        data-shortcut-layer=""
        ref={form}
        aria-busy={busy || undefined}
        onKeyDownCapture={onViewShortcut}
        onKeyDown={onKeyDown}
        onSubmit={(e) => {
          e.preventDefault();
          onSave();
        }}
        className={cn(PANEL, 'flex min-w-0 flex-col overflow-hidden')}
      >
        {kind === 'form' ? <PanelBody>{children}</PanelBody> : children}
        {footer || footerStart ? (
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1 border-t border-border px-2 py-1.5">
            {footerStart ? <div className="mr-auto flex items-center">{footerStart}</div> : null}
            {footer}
          </div>
        ) : null}
      </form>
    </DismissableLayer>
  );
}
