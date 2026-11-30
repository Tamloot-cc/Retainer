import { useState } from 'react';
import { Kbd } from './core.js';
import { Dialog, Input } from './index.js';
import type { ShortcutPage } from './shortcut-page.js';
import { MODIFIER, VIEW_SHORTCUT } from './view-level.js';

export const THEME_SHORTCUT_KEY = "'";
export const THEME_SHORTCUT = `${MODIFIER}${THEME_SHORTCUT_KEY}`;

const pageShortcuts = {
  review: {
    label: 'Pending assertions',
    entries: [
      ['Next / previous assertion', 'J / K'],
      ['Select assertion', 'X'],
      ['Accept assertion', 'A'],
      ['Reject assertion', 'R'],
    ],
  },
  record: {
    label: 'Record',
    entries: [
      ['Post a comment in Comments', `${MODIFIER}Enter`],
      ['Save field edit', `${MODIFIER}Enter`],
    ],
  },
  event: { label: 'Event', entries: [['Post a comment in Comments', `${MODIFIER}Enter`]] },
  chat: {
    label: 'Chat',
    entries: [
      ['Send message', 'Enter'],
      ['Insert line break', 'Shift+Enter'],
    ],
  },
};
export function ShortcutsDialog({
  page,
  onClose,
  returnFocus,
}: {
  page: ShortcutPage | undefined;
  onClose: () => void;
  returnFocus: () => void;
}) {
  const [query, setQuery] = useState('');
  const groups = [
    {
      label: 'Workspace',
      entries: [
        ['Search', `${MODIFIER}K`],
        ['Cycle through views', VIEW_SHORTCUT],
        ['Cycle through themes', THEME_SHORTCUT],
        ['Toggle desktop sidebar', `${MODIFIER}\\`],
      ],
    },
  ];
  if (page) groups.push(pageShortcuts[page]);
  const visibleGroups = groups
    .map((group) => ({
      ...group,
      entries: group.entries.filter((entry) =>
        [group.label, ...entry].join(' ').toLowerCase().includes(query.trim().toLowerCase()),
      ),
    }))
    .filter((group) => group.entries.length);
  return (
    <Dialog
      open
      layout="compact"
      onOpenChange={onClose}
      title="Keyboard shortcuts"
      onOpenAutoFocus={(e) => {
        const field = e.target instanceof Element ? e.target.querySelector('input') : null;
        if (field) {
          e.preventDefault();
          field.focus();
        }
      }}
      onCloseAutoFocus={(e) => {
        e.preventDefault();
        returnFocus();
      }}
    >
      <Input
        type="search"
        aria-label="Search shortcuts"
        placeholder="Search shortcuts…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {visibleGroups.map((group) => (
        <section key={group.label}>
          <h3 className="mb-1 text-xs font-medium text-muted-foreground">{group.label}</h3>
          <dl>
            {group.entries.map(([label, keys]) => (
              <div key={label} className="flex items-center justify-between gap-3 py-1.5 text-sm">
                <dt>{label}</dt>
                <dd>
                  <Kbd>{keys}</Kbd>
                </dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
      {!visibleGroups.length && (
        <p className="text-sm text-muted-foreground">No matching shortcuts.</p>
      )}
    </Dialog>
  );
}
