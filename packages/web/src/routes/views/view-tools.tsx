import { Trans, useLingui } from '@lingui/react/macro';
import {
  ArrowUpDown,
  Columns3,
  Ellipsis,
  ListFilter,
  Search,
  SlidersHorizontal,
} from 'lucide-react';
import { type ReactNode, type RefObject, useLayoutEffect, useRef, useState } from 'react';
import { Button, Menu, MenuAction } from '../../ui/index.js';

export type MobilePanel = {
  trigger: ReactNode;
  open: true;
  onOpenChange: (open: boolean) => void;
};
type Tool = 'filter' | 'sort' | 'columns' | 'options';
type Panel = (mobile?: MobilePanel) => ReactNode;

/** Use the same panels on both layouts. On phones the menu button anchors the chosen panel. */
export function ViewTools({
  phone,
  buttonRef,
  search,
  openSearch,
  filter,
  sort,
  columns,
  options,
  columnsLabel,
  optionsLabel,
  reserveOptions,
  filterCount,
  query,
}: {
  phone: boolean;
  buttonRef: RefObject<HTMLButtonElement | null>;
  search: ReactNode;
  openSearch: () => void;
  filter: Panel;
  sort: Panel;
  columns?: Panel;
  options?: Panel;
  columnsLabel: string;
  optionsLabel: string;
  reserveOptions: boolean;
  filterCount: number;
  query: string;
}) {
  const { t } = useLingui();
  const [selected, setSelected] = useState<Tool | null>(null);
  const restore = useRef(false);
  const searching = useRef(false);
  useLayoutEffect(() => {
    if (!selected && restore.current) {
      restore.current = false;
      if (document.activeElement === document.body) buttonRef.current?.focus();
    }
  }, [selected, buttonRef]);
  if (!phone)
    return (
      <>
        {search}
        {filter()}
        {sort()}
        <div className="size-8 shrink-0 pointer-coarse:size-11">{columns?.()}</div>
        {reserveOptions && (
          <div className="size-8 shrink-0 pointer-coarse:size-11">{options?.()}</div>
        )}
      </>
    );
  const trigger = (
    <Button
      variant="ghost"
      size="icon"
      touch
      ref={buttonRef}
      aria-label={t`View tools`}
      aria-description={
        filterCount
          ? filterCount === 1
            ? t`1 active filter`
            : t`${filterCount} active filters`
          : undefined
      }
      className="relative shrink-0 aria-expanded:bg-selection"
    >
      <Ellipsis size={18} aria-hidden />
      {filterCount > 0 ? (
        <span
          aria-hidden
          className="absolute end-0 top-0 min-w-4 rounded-full bg-primary px-1 text-[10px] leading-4 text-primary-foreground"
        >
          {filterCount}
        </span>
      ) : (
        query && (
          <span aria-hidden className="absolute end-2 top-2 size-1.5 rounded-full bg-primary" />
        )
      )}
    </Button>
  );
  const panel = selected && { filter, sort, columns, options }[selected];
  if (panel)
    return panel({
      trigger,
      open: true,
      onOpenChange: (open) => {
        if (!open) {
          restore.current = true;
          setSelected(null);
        }
      },
    });
  return (
    <Menu
      trigger={trigger}
      label={t`View tools`}
      align="end"
      onCloseAutoFocus={(event) => {
        if (searching.current) {
          event.preventDefault();
          searching.current = false;
        }
      }}
    >
      <MenuAction
        onSelect={() => {
          searching.current = true;
          openSearch();
        }}
      >
        <Search size={16} />
        <Trans>Search this view</Trans>
      </MenuAction>
      <MenuAction onSelect={() => setSelected('filter')}>
        <ListFilter size={16} />
        <Trans>Filter</Trans>{' '}
        {filterCount > 0 && (
          <span aria-hidden className="ms-auto">
            {filterCount}
          </span>
        )}
      </MenuAction>
      <MenuAction onSelect={() => setSelected('sort')}>
        <ArrowUpDown size={16} />
        <Trans>Sort</Trans>
      </MenuAction>
      {columns && (
        <MenuAction onSelect={() => setSelected('columns')}>
          <Columns3 size={16} />
          {columnsLabel}
        </MenuAction>
      )}
      {options && (
        <MenuAction onSelect={() => setSelected('options')}>
          <SlidersHorizontal size={16} />
          {optionsLabel}
        </MenuAction>
      )}
    </Menu>
  );
}
