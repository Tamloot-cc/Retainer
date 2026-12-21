import { Trans, useLingui } from '@lingui/react/macro';
import { Keyboard, Search } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { ShortcutKeys } from './core.js';
import { Dialog, Input } from './index.js';
import {
  composing,
  HELP_SHORTCUT,
  matchesModifier,
  SEARCH_SHORTCUT,
  SIDEBAR_SHORTCUT,
} from './keyboard.js';
import type { ShortcutPage } from './shortcut-page.js';
import { MODIFIER, VIEW_SHORTCUT } from './view-level.js';

const THEME_SHORTCUT_KEY = "'";
export const THEME_SHORTCUT = `${MODIFIER}${THEME_SHORTCUT_KEY}`;

export function matchesThemeShortcut(event: KeyboardEvent) {
  return (
    (MODIFIER === '⌘' ? event.metaKey : event.ctrlKey) && matchesModifier(event, THEME_SHORTCUT_KEY)
  );
}

export function ShortcutsDialog({
  pages,
  desktop,
  searchAvailable,
  onClose,
  returnFocus,
}: {
  pages: ShortcutPage[];
  desktop: boolean;
  searchAvailable: boolean;
  onClose: () => void;
  returnFocus: () => void;
}) {
  const { t } = useLingui();
  const [query, setQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  // The reference can open over a non-modal record sheet. Handle Escape
  // before the sheet's document listener while focus is in the reference.
  useLayoutEffect(() => {
    function dismiss(event: KeyboardEvent) {
      if (
        event.key !== 'Escape' ||
        !(event.target instanceof Node) ||
        !search.current?.closest('[role="dialog"]')?.contains(event.target)
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat && !composing(event)) onClose();
    }
    window.addEventListener('keydown', dismiss, true);
    return () => window.removeEventListener('keydown', dismiss, true);
  }, [onClose]);
  const workspace: ShortcutPage = {
    label: t`Workspace`,
    entries: [
      ...(searchAvailable ? [[t`Search workspace`, SEARCH_SHORTCUT] as const] : []),
      [t`Cycle through views`, VIEW_SHORTCUT],
      [t`Cycle through themes`, THEME_SHORTCUT],
      ...(desktop ? [[t`Toggle desktop sidebar`, SIDEBAR_SHORTCUT] as const] : []),
      [t`Show keyboard shortcuts`, HELP_SHORTCUT],
    ],
  };
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const visibleGroups = [...pages, workspace]
    .map((group) => ({
      ...group,
      id: group === workspace ? 'workspace' : `page:${group.label}`,
      entries: group.entries.filter(([label, keys]) => {
        const text =
          `${group.label} ${label} ${keys} ${keys.replaceAll('⌘', 'Cmd ')}`.toLowerCase();
        return terms.every((term) => text.includes(term));
      }),
    }))
    .filter((group) => group.entries.length);
  return (
    <Dialog
      open
      layout="reference"
      onOpenChange={onClose}
      title={t`Keyboard shortcuts`}
      icon={<Keyboard size={18} aria-hidden />}
      onOpenAutoFocus={(e) => {
        e.preventDefault();
        search.current?.focus();
      }}
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        // Another dialog may already have taken focus during the close.
        if (document.activeElement === document.body) returnFocus();
      }}
    >
      <div className="relative [&_input]:h-10 [&_input]:ps-9">
        <Search
          size={16}
          aria-hidden
          className="pointer-events-none absolute start-3 top-3 text-muted-foreground"
        />
        <Input
          ref={search}
          type="search"
          aria-label={t`Search shortcuts`}
          placeholder={t`Search shortcuts…`}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      <div className="min-h-0 overflow-auto divide-y divide-border">
        {visibleGroups.map((group) => (
          <section key={group.id} className="px-1 py-2 first:pt-0 last:pb-0">
            <h3 className="mb-1 text-xs font-semibold text-muted-foreground">{group.label}</h3>
            <dl>
              {group.entries.map(([label, keys]) => (
                <div
                  key={label}
                  className="flex min-h-9 items-center justify-between gap-3 py-1 text-sm"
                >
                  <dt>{label}</dt>
                  <dd>
                    <ShortcutKeys keys={keys} />
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
        {!visibleGroups.length && (
          <p role="status" className="text-sm text-muted-foreground">
            <Trans>No matching shortcuts.</Trans>
          </p>
        )}
      </div>
    </Dialog>
  );
}
