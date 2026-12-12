import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useMemo, useSyncExternalStore } from 'react';
import { useWorkspace } from '../api/client.js';

type Draft<T> = { value: T; revision: string };
type Store = { drafts: Map<string, Draft<unknown>>; listeners: Set<() => void> };
const stores = new WeakMap<QueryClient, Store>();

export function clearDrafts(client: QueryClient) {
  const store = stores.get(client);
  store?.drafts.clear();
  store?.listeners.forEach((notify) => {
    notify();
  });
}

/** Private to the session, with synchronous updates for controlled text fields. */
export function useDraft<T>(kind: string, ...context: string[]) {
  const { session } = useWorkspace();
  const client = useQueryClient();
  const key = JSON.stringify([
    session.workspace.id,
    session.actor.type,
    session.actor.id,
    kind,
    ...context,
  ]);
  const { subscribe, read, write, clear, restore } = useMemo(() => {
    let store = stores.get(client);
    if (!store) {
      store = { drafts: new Map(), listeners: new Set() };
      stores.set(client, store);
    }
    const { drafts, listeners } = store;
    const read = () => drafts.get(key) as Draft<T> | undefined;
    const notify = () => {
      for (const listener of listeners) listener();
    };
    function write(value: T) {
      drafts.set(key, { value, revision: crypto.randomUUID() });
      notify();
    }
    return {
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      read,
      write,
      restore(value: T) {
        if (!read()) write(value);
      },
      clear(revision: string) {
        if (read()?.revision !== revision) return;
        drafts.delete(key);
        notify();
      },
    };
  }, [client, key]);
  const draft = useSyncExternalStore(subscribe, read);
  return { draft, write, clear, restore };
}
