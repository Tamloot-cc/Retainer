import { useEffect, useState } from 'react';
import type { ViewSearch } from '../state.js';

/** Remembers the view last shown for an object; `''` for all records. */
const lastViewKey = (workspace: string, object: string) =>
  `retainer:view:v1:${workspace}:${object}`;

export function usePinnedView(workspace: string, object: string) {
  return usePinned(`retainer:pinned-view:v1:${workspace}:${object}`);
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

export function rememberView(workspace: string, object: string, id: string | undefined) {
  try {
    localStorage.setItem(lastViewKey(workspace, object), id ?? '');
  } catch {
    /* Not remembering is fine. */
  }
}

export function hasExplicitView(search: ViewSearch) {
  return !!(
    search.layout ||
    search.view ||
    search.draft ||
    search.build ||
    search.filter ||
    search.sort
  );
}

/**
 * Opening an object without `?view=` (from the sidebar, say) shows the view
 * pinned here, falling back to the last selection. Only once per visit, and never over
 * an address that has its own filter or sort.
 */
export function useLastView(
  workspace: string,
  object: string,
  search: ViewSearch,
  pinned: string | null,
  select: (id: string | undefined, options: { replace?: boolean }) => void,
): boolean {
  const explicit = hasExplicitView(search);
  const [last] = useState(() => {
    if (explicit) return '';
    if (pinned !== null) return pinned;
    try {
      return localStorage.getItem(lastViewKey(workspace, object)) ?? '';
    } catch {
      return '';
    }
  });
  const [done, setDone] = useState(!last);
  useEffect(() => {
    if (done) return;
    if (explicit) setDone(true);
    else select(last, { replace: true });
  }, [done, explicit, last, select]);
  // Stay blocked until navigation commits the remembered view to the address.
  return !done && !explicit;
}
