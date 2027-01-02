import {
  AGENT_CHANNELS,
  type AgentChannel,
  type AgentDetail,
  type AgentPage,
  type AssignmentQuestion,
  type AssignmentSummary,
  type Session,
} from '@retainer/shared';
import { type QueryKey, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { api, useWorkspace } from '../../api/client.js';
import { isTransientReadError, readWithStaleData } from '../../api/read-errors.js';
import { jobObjects } from '../jobs/plain.js';
import { byCursor } from '../state.js';

export const agentsKey = (workspaceId: string) => [workspaceId, 'agents'] as const;
/** How often a page with work in progress reads it again. */
export const LIVE_POLL_MS = 5000;
export const LIST_POLL_MS = 15_000;

export const AGENT_TABS = ['assignments', 'conversations', 'setup'] as const;
export type AgentTab = (typeof AGENT_TABS)[number];
/** The parts of Setup, one shown at a time. */
export const AGENT_SECTIONS = [
  'instructions',
  'starts',
  'can',
  'limits',
  ...AGENT_CHANNELS,
  'versions',
] as const;
export type AgentSection = (typeof AGENT_SECTIONS)[number];
/** An agent page's address: its tab, what the tab shows, and what is open in it. */
export type AgentSearch = {
  tab?: AgentTab;
  show?: 'ended' | 'routines';
  channel?: AgentChannel;
  section?: AgentSection;
  assignment?: string;
  conversation?: string;
};

export function validateAgentSearch(raw: Record<string, unknown>): AgentSearch {
  const tab = AGENT_TABS.find((value) => value === raw.tab);
  const channel = AGENT_CHANNELS.find((value) => value === raw.channel);
  const section = AGENT_SECTIONS.find((value) => value === raw.section);
  const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
  const assignment = text(raw.assignment);
  const conversation = text(raw.conversation);
  return {
    ...(tab && { tab }),
    ...((raw.show === 'ended' || raw.show === 'routines') && { show: raw.show }),
    ...(channel && { channel }),
    ...(section && { section }),
    ...(assignment && { assignment }),
    ...(conversation && { conversation }),
  };
}

/** What a list's error and its next page need of it. */
export type AgentPages = Pick<ReturnType<typeof useAgentPages<unknown>>, 'query' | 'loaded'>;

/** Pages of one of the agents' lists, kept on screen while they are read again. */
export function useAgentPages<T, P extends AgentPage<T> = AgentPage<T>>({
  key,
  read,
  poll = false,
  enabled = true,
}: {
  key: QueryKey;
  read: (page: { cursor?: string; signal: AbortSignal }) => Promise<P>;
  /** How often to read them again, or false. */
  poll?: number | false;
  enabled?: boolean;
}) {
  const { session } = useWorkspace();
  const query = useInfiniteQuery({
    ...byCursor,
    queryKey: [...agentsKey(session.workspace.id), ...key],
    queryFn: (context) =>
      readWithStaleData(context, () =>
        read({
          signal: context.signal,
          ...(context.pageParam ? { cursor: context.pageParam } : {}),
        }),
      ),
    enabled,
    refetchInterval: poll,
  });
  const pages = query.error && !isTransientReadError(query.error) ? undefined : query.data?.pages;
  return { query, loaded: !!pages, pages, items: pages?.flatMap(({ items }) => items) ?? [] };
}

/** An open question, with the work that asked it. */
export type AskedByAgent = { question: AssignmentQuestion; assignment: AssignmentSummary };

/** Every item of a list that comes in pages. */
export async function everyPage<T>(
  read: (page: { limit: number; cursor?: string }) => Promise<AgentPage<T>>,
): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | null | undefined;
  do {
    const page = await read({ limit: 100, ...(cursor && { cursor }) });
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return items;
}

/** The assignments that wait for the reader's answer. Home's badge and its list share this read. */
export function useAgentQuestions(session: Session, { enabled = true, poll = LIST_POLL_MS } = {}) {
  const query = useQuery({
    queryKey: [...agentsKey(session.workspace.id), 'questions'],
    // All of them, since the badge counts them and the list has no pages of its own.
    queryFn: (context) =>
      readWithStaleData(context, () =>
        everyPage((page) =>
          api.assignments({ ...page, attention: 'mine', signal: context.signal }),
        ),
      ),
    enabled: enabled && session.agentsAvailable === true,
    // Someone else, or their agent, may answer first.
    refetchInterval: poll,
  });
  const items = !query.error || isTransientReadError(query.error) ? (query.data ?? []) : [];
  return {
    query,
    /** Read, or not there to read. */
    settled: !query.isEnabled || query.isSuccess,
    questions: items.flatMap((assignment): AskedByAgent[] =>
      assignment.questionsForYou.map((question) => ({ question, assignment })),
    ),
  };
}

export function useRefreshAgents() {
  const { session } = useWorkspace();
  const client = useQueryClient();
  return () => client.invalidateQueries({ queryKey: agentsKey(session.workspace.id) });
}

/** The record types and tools an agent can name, for saying them in words. Until `loaded`, one
 * that is not listed is not known to be missing. */
export function useAgentWords() {
  const { session, schema } = useWorkspace();
  const query = useQuery({
    queryKey: [...agentsKey(session.workspace.id), 'capabilities'],
    queryFn: ({ signal }) => api.agentCapabilities(signal),
    staleTime: 60_000,
  });
  const { data } = query;
  const words = useMemo(
    () => ({
      loaded: !!data,
      objects: jobObjects(data && { objects: data.recordTypes }, schema),
      extensionTools: data?.extensionTools ?? [],
      numbers: data?.numbers ?? [],
    }),
    [data, schema],
  );
  return { query, ...words };
}

/** The version an agent runs, with what its code exports. Read only for an agent with code. */
export function useRunningVersion({
  id,
  versionId,
  definition,
}: Pick<AgentDetail, 'id' | 'versionId' | 'definition'>) {
  const { session } = useWorkspace();
  return useQuery({
    queryKey: [...agentsKey(session.workspace.id), 'version', id, versionId],
    queryFn: ({ signal }) => api.agentVersion(id, versionId ?? '', signal),
    enabled: !!definition?.code && !!versionId,
    staleTime: 60_000,
  });
}

/** What the agent's functions and extension tools do, by name. */
export function useToolDescriptions(agent: AgentDetail) {
  const { extensionTools } = useAgentWords();
  const { data } = useRunningVersion(agent);
  return useMemo(
    () =>
      new Map(
        [...extensionTools, ...(data?.exports?.tools ?? [])].map(({ name, description }) => [
          name,
          description,
        ]),
      ),
    [extensionTools, data],
  );
}

/** A text to send once: trying the same text again after a failure cannot send it twice. */
export function useOnceKey() {
  const [sent, setSent] = useState<{ text: string; key: string }>();
  return {
    keyFor: (text: string) => {
      if (sent?.text === text) return sent.key;
      const key = crypto.randomUUID();
      setSent({ text, key });
      return key;
    },
    done: () => setSent(undefined),
  };
}

/** The ways an agent reaches people, each with its mailbox or number while that is still there. */
export function useAgentChannels({ definition, mailbox }: AgentDetail) {
  const { numbers } = useAgentWords();
  const { email, whatsapp, phone } = definition?.channels ?? {};
  const numberOf = (id: string) => numbers.find((entry) => entry.id === id)?.number ?? null;
  const channels: { kind: AgentChannel; address: string | null }[] = [
    ...(email ? [{ kind: 'email' as const, address: mailbox?.label ?? null }] : []),
    ...(whatsapp ? [{ kind: 'whatsapp' as const, address: numberOf(whatsapp.numberId) }] : []),
    ...(phone ? [{ kind: 'phone' as const, address: numberOf(phone.numberId) }] : []),
  ];
  return channels;
}
