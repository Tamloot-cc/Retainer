import { createContext, useContext, useEffect } from 'react';

export type ShortcutPage = 'review' | 'record' | 'event' | 'chat';
export const ShortcutPageContext = createContext<((page: ShortcutPage | undefined) => void) | null>(
  null,
);

/** The mounted surface knows which shortcuts its controls actually support. */
export function usePageShortcuts(page: ShortcutPage | undefined) {
  const setPage = useContext(ShortcutPageContext);
  useEffect(() => {
    if (!page || !setPage) return;
    setPage(page);
    return () => setPage(undefined);
  }, [page, setPage]);
}
