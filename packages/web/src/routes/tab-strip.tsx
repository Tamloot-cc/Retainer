import { Trans, useLingui } from '@lingui/react/macro';
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  Ellipsis,
  Lock,
  type LucideIcon,
  Pin,
  PinOff,
} from 'lucide-react';
import { Children, type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { cn } from '../ui/core.js';
import {
  Button,
  IconLabel,
  Menu,
  MenuAction,
  MenuChoice,
  MenuChoices,
  MenuSeparator,
} from '../ui/index.js';
import { moveColumn as moveTab } from './views/list-state.js';

export type StripTab = {
  id: string;
  name: string;
  icon: LucideIcon;
  description?: string | null | undefined;
  /** Only this person sees it: shown with a lock. */
  onlyYou?: boolean;
  /** Kept at the end; can't be pinned or moved, such as a draft. */
  fixed?: boolean;
};

/** Keep only available tabs and append new ones in their original order. */
export function orderedTabs<T extends { id: string }>(tabs: T[], order: unknown): T[] {
  if (!Array.isArray(order)) return tabs;
  const remaining = new Map(tabs.map((tab) => [tab.id, tab]));
  const result: T[] = [];
  for (const id of order) {
    const tab = remaining.get(id);
    if (tab) {
      result.push(tab);
      remaining.delete(id);
    }
  }
  return [...result, ...remaining.values()];
}

/** The order this browser keeps for a strip's tabs. */
export function savedTabOrder(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? '[]');
  } catch {
    return [];
  }
}

/** What this browser opens first, kept under `key`. */
export function usePinned(key: string) {
  const [pinned, setPinned] = useState(() => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  });
  return [
    pinned,
    (id: string | null) => {
      setPinned(id);
      try {
        if (id === null) localStorage.removeItem(key);
        else localStorage.setItem(key, id);
      } catch {
        /* Storage may be disabled. */
      }
    },
  ] as const;
}

/**
 * The tabs over a page that shows one saved thing at a time: a list's views, or
 * the dashboards. The open tab is also its menu. Tabs scroll sideways, and in a
 * narrow space only the open one shows, with the others in its menu.
 */
export function TabStrip({
  tabs: available,
  selected,
  phone,
  orderKey,
  pinned,
  onPin,
  labels,
  onSelect,
  menuDetail,
  children,
}: {
  tabs: StripTab[];
  selected: string;
  phone: boolean;
  /** Where this browser keeps the order. */
  orderKey: string;
  /** The tab that opens first. */
  pinned: string | null;
  onPin: (id: string | null) => void;
  labels: {
    /** The open tab's accessible name. */
    open: (name: string) => string;
    menu: string;
    list: string;
    all: string;
    pin: string;
    unpin: string;
    pinned: string;
  };
  onSelect: (id: string) => void;
  /** A quiet line under the name in the open tab's menu. */
  menuDetail?: ReactNode;
  /** The open tab's own menu entries. */
  children?: ReactNode;
}) {
  const { t } = useLingui();
  const strip = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  const [compact, setCompact] = useState(false);
  const [order, setOrder] = useState(() => savedTabOrder(orderKey));
  const dragged = useRef<string | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const focusSelected = useRef(false);
  const movable = orderedTabs(
    available.filter((tab) => !tab.fixed),
    order,
  );
  const ids = movable.map((tab) => tab.id);
  const tabs = [...movable, ...available.filter((tab) => tab.fixed)];
  const index = ids.indexOf(selected);
  const rendered = JSON.stringify(tabs.map(({ id, name, onlyYou }) => [id, name, onlyYou]));
  function choose(id: string) {
    if (id === selected) return;
    focusSelected.current = true;
    onSelect(id);
  }
  function move(from: string, to: string) {
    const next = moveTab(ids, from, to);
    if (next === ids) return;
    setOrder(next);
    try {
      localStorage.setItem(orderKey, JSON.stringify(next));
    } catch {
      /* Keep the order for this visit. */
    }
  }
  function endDrag() {
    dragged.current = null;
    setTarget(null);
  }

  // Re-measure when labels or selection change even if the outer width is fixed.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the rendered tabs determine scrollWidth.
  useLayoutEffect(() => {
    const node = strip.current;
    if (!node) return;
    if (focusSelected.current) {
      node.querySelector<HTMLButtonElement>('[aria-current]')?.focus({ preventScroll: true });
      focusSelected.current = false;
    }
    function measure() {
      if (!node) return;
      setCompact((node.parentElement?.clientWidth ?? node.clientWidth) < (phone ? 380 : 230));
      setOverflow(node.scrollWidth > node.clientWidth);
      node.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    if (node.parentElement) observer.observe(node.parentElement);
    return () => observer.disconnect();
  }, [selected, rendered, compact, phone]);
  const choices = (
    <MenuChoices value={selected} onChange={choose}>
      {tabs.map((tab) => (
        <MenuChoice
          key={tab.id}
          value={tab.id}
          end={tab.id === pinned ? <Pin size={13} /> : tab.onlyYou ? <Lock size={13} /> : undefined}
        >
          <IconLabel icon={tab.icon}>{tab.name}</IconLabel>
        </MenuChoice>
      ))}
    </MenuChoices>
  );
  const ownEntries = Children.toArray(children).length > 0;
  const choicesInMenu = (compact || (phone && overflow)) && tabs.length > 1;
  return (
    <>
      <div
        ref={strip}
        className={cn(
          'flex min-w-0 items-center overflow-x-auto [scrollbar-width:none]',
          compact && 'w-full max-w-[240px]',
        )}
      >
        {/* Max-content keeps equal tracks sized to the longest tab even when the strip scrolls. */}
        <div
          className={
            compact ? 'w-full' : 'grid w-max shrink-0 grid-flow-col auto-cols-[minmax(168px,1fr)]'
          }
        >
          {tabs.map((tab) => {
            const active = selected === tab.id;
            if (compact && !active) return null;
            const Icon = pinned === tab.id ? Pin : tab.icon;
            const label = active ? labels.open(tab.name) : tab.name;
            const hasMenu = active && (!tab.fixed || ownEntries || choicesInMenu);
            const button = (
              <Button
                variant="ghost"
                size="small"
                touch
                key={tab.id}
                draggable={!compact && !tab.fixed && ids.length > 1}
                onDragStart={(event) => {
                  dragged.current = tab.id;
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', tab.name);
                }}
                onDragOver={(event) => {
                  if (dragged.current === null || tab.fixed) return;
                  event.preventDefault();
                  setTarget(tab.id);
                }}
                onDrop={(event) => {
                  if (dragged.current === null || tab.fixed) return;
                  event.preventDefault();
                  move(dragged.current, tab.id);
                  endDrag();
                }}
                onDragEnd={endDrag}
                aria-current={active ? 'page' : undefined}
                aria-label={label}
                tooltip={[
                  tab.name,
                  tab.description,
                  tab.onlyYou ? t`Only you` : '',
                  pinned === tab.id ? labels.pinned : '',
                  hasMenu ? labels.menu : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
                className={cn(
                  'h-9 md:h-9 min-w-0 max-w-[240px] gap-1.5 rounded-b-none rounded-t-lg border border-transparent px-3 focus-visible:-outline-offset-2',
                  active &&
                    'border-border border-b-transparent bg-background text-foreground [&>svg:first-child]:text-primary',
                  target === tab.id && 'ring-2 ring-inset ring-primary',
                  compact && 'w-full px-1.5 @max-[23rem]/view:gap-1',
                )}
                onClick={active ? undefined : () => choose(tab.id)}
              >
                <Icon size={14} aria-hidden className={!phone && compact ? 'hidden' : undefined} />
                <span className="truncate">{tab.name}</span>
                {tab.onlyYou && (
                  <Lock
                    size={11}
                    aria-hidden
                    className={!phone && compact ? 'hidden' : undefined}
                  />
                )}
                <ChevronDown size={13} aria-hidden className={hasMenu ? undefined : 'invisible'} />
              </Button>
            );
            if (!hasMenu) return button;
            return (
              <Menu openOnClick key={tab.id} label={labels.menu} trigger={button}>
                <div className="px-2 py-1 text-xs text-muted-foreground wrap-anywhere">
                  {tab.name}
                  {menuDetail ? <div>{menuDetail}</div> : null}
                </div>
                {!tab.fixed && (
                  <MenuAction onSelect={() => onPin(pinned === selected ? null : selected)}>
                    {pinned === selected ? <PinOff size={14} /> : <Pin size={14} />}
                    {pinned === selected ? labels.unpin : labels.pin}
                  </MenuAction>
                )}
                {!tab.fixed && ids.length > 1 && (
                  <>
                    <MenuAction
                      disabled={index <= 0}
                      onSelect={() => move(selected, ids[index - 1] ?? selected)}
                    >
                      <ArrowLeft size={14} className="rtl:rotate-180" />
                      <Trans>Move earlier</Trans>
                    </MenuAction>
                    <MenuAction
                      disabled={index < 0 || index >= ids.length - 1}
                      onSelect={() => move(selected, ids[index + 1] ?? selected)}
                    >
                      <ArrowRight size={14} className="rtl:rotate-180" />
                      <Trans>Move later</Trans>
                    </MenuAction>
                  </>
                )}
                {children}
                {choicesInMenu && (
                  <>
                    <MenuSeparator />
                    {choices}
                  </>
                )}
              </Menu>
            );
          })}
        </div>
      </div>
      {overflow && !phone && !compact && (
        <Menu
          label={labels.list}
          trigger={
            <Button variant="ghost" size="icon" touch className="shrink-0" aria-label={labels.all}>
              <Ellipsis size={16} />
            </Button>
          }
        >
          {choices}
        </Menu>
      )}
    </>
  );
}
