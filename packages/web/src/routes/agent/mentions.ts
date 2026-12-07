import { emailsValueSchema, phonesValueSchema, type WorkspaceBindingsView } from '@retainer/shared';
import { useQuery } from '@tanstack/react-query';
import { api, useWorkspace } from '../../api/client.js';
import { useDebounced } from '../state.js';

type Range = { start: number; end: number };
export type DraftMention = Range & { id: string };
export type MentionQuery = Range & { query: string };

export function mentionQuery(text: string, caret: number, mentions: readonly DraftMention[]) {
  if (/[\p{L}\p{M}\p{N}]/u.test(text.charAt(caret))) return undefined;
  const match = /(?:^|[\s([{])@([\p{L}\p{M}\p{N} .’'-]*)$/u.exec(text.slice(0, caret));
  if (!match) return undefined;
  const raw = match[1] ?? '';
  const query = raw.trim();
  if (raw.length > 64 || query.split(/\s+/).length > 4) return undefined;
  const start = caret - raw.length - 1;
  if (mentions.some((mention) => mention.start <= start && start < mention.end)) return undefined;
  return { start, end: caret, query };
}

/** Keep identities outside the edited span and drop the identity of any changed mention. */
export function updateMentions(
  mentions: readonly DraftMention[],
  previous: string,
  next: string,
  caret: number,
): DraftMention[] {
  if (previous === next) return [...mentions];
  const delta = next.length - previous.length;
  // The caret disambiguates edits beside mentions with identical display text.
  const prefixLimit = Math.max(0, caret - Math.max(0, delta));
  let prefix = 0;
  while (prefix < prefixLimit && previous[prefix] === next[prefix]) prefix++;
  let oldEnd = previous.length;
  let newEnd = next.length;
  while (newEnd > caret && oldEnd > prefix && previous[oldEnd - 1] === next[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  return mentions
    .flatMap((mention) => {
      if (mention.end <= prefix) return [mention];
      if (mention.start >= oldEnd)
        return [{ id: mention.id, start: mention.start + delta, end: mention.end + delta }];
      return [];
    })
    .filter((mention) => !/[\p{L}\p{M}\p{N}]/u.test(next.charAt(mention.end)));
}

/** The chat stream still takes a single text part. Keep each selected identity next to its label. */
export function messageWithMentions(text: string, mentions: readonly DraftMention[]) {
  let result = text;
  for (const { end, id } of [...mentions].sort((a, b) => b.end - a.end)) {
    result = `${result.slice(0, end)} [record ID: ${id}]${result.slice(end)}`;
  }
  return result.trim();
}

export function useMentionContacts(
  binding: WorkspaceBindingsView['contact'] | undefined,
  query?: string,
) {
  const { session } = useWorkspace();
  const search = useDebounced(query);
  const ready = !!binding && query !== undefined && search === query;
  const contacts = useQuery({
    queryKey: [
      session.workspace.id,
      'chat-contacts',
      binding?.object.id,
      binding?.object.name,
      search,
    ],
    enabled: ready,
    queryFn: ({ signal }) =>
      api.queryRecords(
        binding?.object.name ?? '',
        {
          search: search || undefined,
          sort: [{ field: 'updatedAt', direction: 'desc' }],
          limit: 8,
        },
        signal,
      ),
    retry: false,
  });
  const items = ready
    ? (contacts.data?.records ?? []).map((record) => {
        const email = emailsValueSchema.safeParse(record.fields[binding.emails.name]).data;
        const phone = phonesValueSchema.safeParse(record.fields[binding.phones.name]).data;
        const handle =
          email?.primary ??
          email?.additional[0] ??
          phone?.primary?.number ??
          phone?.additional[0]?.number;
        return {
          id: record.id,
          label: record.label || handle || binding.object.name,
          detail: record.label ? handle : undefined,
        };
      })
    : [];
  return {
    items,
    loading: !ready || contacts.isPending,
    empty:
      contacts.isError && ready
        ? 'Couldn’t load contacts'
        : !ready || contacts.isPending
          ? 'Looking up contacts…'
          : 'No matching contacts',
  };
}
