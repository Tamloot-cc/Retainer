import { useEffect, useState } from 'react';
import type { ViewSearch } from '../state.js';

/** Remembers the view last shown for an object; `''` for all records. */
const lastViewKey = (workspace: string, object: string) =>
  `retainer:view:v1:${workspace}:${object}`;

export function rememberView(workspace: string, object: string, id: string | undefined) {
  try {
    localStorage.setItem(lastViewKey(workspace, object), id ?? '');
  } catch {
    /* Not remembering is fine. */
  }
}

/**
 * Opening an object without `?view=` (from the sidebar, say) shows the view
 * last shown here. Only once per visit, and never over
 * an address that has its own filter or sort.
 */
export function useLastView(
  workspace: string,
  object: string,
  search: ViewSearch,
  select: (id: string | undefined, options: { replace?: boolean }) => void,
): boolean {
  const [last] = useState(() => {
    if (search.view || search.draft || search.build || search.filter || search.sort) return '';
    try {
      return localStorage.getItem(lastViewKey(workspace, object)) ?? '';
    } catch {
      return '';
    }
  });
  const [done, setDone] = useState(!last);
  const explicit = !!(search.view || search.draft || search.build || search.filter || search.sort);
  useEffect(() => {
    if (done) return;
    if (explicit) setDone(true);
    else select(last, { replace: true });
  }, [done, explicit, last, select]);
  // Stay blocked until navigation commits the remembered view to the address.
  return !done && !explicit;
}
