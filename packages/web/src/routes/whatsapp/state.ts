import { RetainerApiError } from '@retainer/sdk';
import type { WhatsAppChat, WhatsAppChatFilters, WhatsAppPageState } from '@retainer/shared';
import {
  type QueryClient,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import { api, useAuth, useWorkspace } from '../../api/client.js';
import { readWithStaleData, staleRead } from '../../api/read-errors.js';
import { byCursor } from '../state.js';

const LIST_POLL_MS = 10_000;
const CHAT_POLL_MS = 5_000;

const whatsAppKey = (workspaceId: string) => [workspaceId, 'whatsapp'] as const;
const pageKey = (workspaceId: string) => [...whatsAppKey(workspaceId), 'page'] as const;

/** The page's address: what the list is narrowed to. */
export type WhatsAppSearch = {
  q?: string;
  object?: string;
  unmatched?: true;
  number?: string;
  /** The record open in the side sheet. */
  record?: string;
};
export function validateWhatsAppSearch(raw: Record<string, unknown>): WhatsAppSearch {
  const text = (key: string) => {
    const value = raw[key];
    return typeof value === 'string' && value ? value : undefined;
  };
  const [q, object, number, record] = ['q', 'object', 'number', 'record'].map(text);
  return {
    ...(q && { q }),
    ...(raw.unmatched === true ? { unmatched: true } : object && { object }),
    ...(number && { number }),
    ...(record && { record }),
  };
}
export const chatFilters = ({ q, object, unmatched, number }: WhatsAppSearch) =>
  ({ search: q, object, unmatched, number }) satisfies WhatsAppChatFilters;

/** Once the page is off, going back to it must not show the chats read before. */
function forgetChats(client: QueryClient, workspaceId: string) {
  for (const part of ['chats', 'chat'])
    client.removeQueries({ queryKey: [...whatsAppKey(workspaceId), part], type: 'inactive' });
}

/** Whether the page is on, and the workspace's WhatsApp numbers. */
export function useWhatsAppPage(enabled = true) {
  const { session } = useWorkspace();
  return useQuery({
    queryKey: pageKey(session.workspace.id),
    queryFn: staleRead(async ({ client, signal }) => {
      const state = await api.whatsAppPage(signal);
      if (!state.on) forgetChats(client, session.workspace.id);
      return state;
    }),
    enabled,
  });
}

/** For the sidebar: what the session said when it opened, until the page or its switch says more. */
export function useWhatsAppOn(): boolean {
  const { session } = useAuth();
  const { data } = useQuery({
    queryKey: pageKey(session.workspace.id),
    queryFn: ({ signal }) => api.whatsAppPage(signal),
    enabled: false,
  });
  return data?.on ?? session.whatsappPage === true;
}

export function useKeepWhatsAppPage() {
  const client = useQueryClient();
  const { session } = useWorkspace();
  const id = session.workspace.id;
  return useCallback(
    async (state: WhatsAppPageState) => {
      // A read that began before the switch would put the old answer back.
      await client.cancelQueries({ queryKey: whatsAppKey(id) });
      client.setQueryData(pageKey(id), state);
      if (!state.on) forgetChats(client, id);
    },
    [client, id],
  );
}

export const isPageOff = (error: unknown) =>
  error instanceof RetainerApiError && error.code === 'whatsapp_page_off';

// A refresh reads every part that was scrolled to, so a longer list refreshes less often.
const every =
  (ms: number) =>
  (query: { state: { data?: { pages: unknown[] } | undefined; error: Error | null } }) =>
    isPageOff(query.state.error) ? false : ms * Math.max(1, query.state.data?.pages.length ?? 1);

export function useChats(filters: WhatsAppChatFilters, enabled: boolean) {
  const { session } = useWorkspace();
  return useInfiniteQuery({
    queryKey: [...whatsAppKey(session.workspace.id), 'chats', filters],
    queryFn: (context) =>
      readWithStaleData(context, () =>
        api.whatsAppChats({ ...filters, cursor: context.pageParam, signal: context.signal }),
      ),
    ...byCursor,
    enabled,
    refetchInterval: every(LIST_POLL_MS),
  });
}

export function useChat(id: string) {
  const { session } = useWorkspace();
  return useInfiniteQuery({
    queryKey: [...whatsAppKey(session.workspace.id), 'chat', id],
    queryFn: (context) =>
      readWithStaleData(context, () =>
        api.whatsAppChat(id, { cursor: context.pageParam, signal: context.signal }),
      ),
    ...byCursor,
    refetchInterval: every(CHAT_POLL_MS),
  });
}

type Placed = {
  chat: WhatsAppChat;
  /** Its last message when it got this place. */
  at: string;
};
const place = (chats: WhatsAppChat[]): Placed[] =>
  chats.map((chat) => ({ chat, at: chat.lastMessageAt }));

/** The rows someone is on: updated where they are, with older chats added below them. */
export function holdOrder(rows: Placed[], live: WhatsAppChat[]): Placed[] {
  const now = new Map(live.map((chat) => [chat.id, chat]));
  const oldest = rows.map(({ at }) => at).sort()[0] ?? '';
  const held = rows.map(({ chat, at }) => ({ chat: now.get(chat.id) ?? chat, at }));
  const known = new Set(rows.map(({ chat }) => chat.id));
  return [
    ...held,
    ...place(live.filter((chat) => !known.has(chat.id) && chat.lastMessageAt <= oldest)),
  ];
}

/** How many chats would move above these rows: new ones, and those with a new message. */
export function waitingChats(rows: Placed[], live: WhatsAppChat[]): number {
  const places = new Map(rows.map(({ chat }, i) => [chat.id, i]));
  return live.filter((chat) => {
    const row = places.get(chat.id);
    return (
      row === undefined ||
      ((rows[row]?.at ?? '') < chat.lastMessageAt &&
        rows.slice(0, row).some((above) => above.chat.lastMessageAt < chat.lastMessageAt))
    );
  }).length;
}

/**
 * The rows to show for the newest answer. While someone is `using` the list,
 * no row moves: what would move them is counted in `waiting` until `accept`.
 */
export function useSteadyChats(live: WhatsAppChat[], using: boolean) {
  const [state, setState] = useState(() => ({ live, using, rows: place(live) }));
  let current = state;
  if (state.live !== live || state.using !== using) {
    // An empty list has nothing to hold in place.
    const rows = using && state.rows.length ? holdOrder(state.rows, live) : place(live);
    current = { live, using, rows };
    setState(current);
  }
  return {
    chats: current.rows.map(({ chat }) => chat),
    waiting: using ? waitingChats(current.rows, live) : 0,
    accept: () => setState({ live, using, rows: place(live) }),
  };
}
