import { createContext, useContext, useLayoutEffect, useRef } from 'react';

export type ShortcutEntry = readonly [label: string, keys: string];
export type ShortcutPage = {
  label: string;
  entries: readonly ShortcutEntry[];
  /** A sheet takes precedence over the route underneath it. */
  sheet?: boolean;
};
export const ShortcutSheetContext = createContext(false);

export const ShortcutPageContext = createContext<
  ((read: () => ShortcutPage | undefined) => () => void) | null
>(null);

/** Mounted controls report what is available when the reference is opened. */
export function usePageShortcuts(page: ShortcutPage | undefined) {
  const register = useContext(ShortcutPageContext);
  const sheet = useContext(ShortcutSheetContext);
  const current = useRef(page);
  useLayoutEffect(() => {
    current.current = page && { ...page, sheet };
  });
  useLayoutEffect(() => register?.(() => current.current), [register]);
}
