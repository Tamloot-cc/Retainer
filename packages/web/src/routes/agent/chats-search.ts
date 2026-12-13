import type { Session } from '@retainer/shared';
import { canMutate } from '../../api/client.js';

/** What a feature page's New entry starts in the chat (chat-builds.md §5.2). */
export type StarterKind = 'dashboard' | 'view' | 'job' | 'voice_agent';
export type SkillKind = StarterKind;

/** The chat index's search: `/chat?new=view&object=company`. */
export type ChatsSearch = { new?: StarterKind; object?: string };

const KINDS: readonly StarterKind[] = ['dashboard', 'view', 'job', 'voice_agent'];

export function validateChatsSearch(raw: Record<string, unknown>): ChatsSearch {
  const kind = KINDS.find((k) => k === raw.new);
  if (!kind) return {};
  return kind === 'view' && typeof raw.object === 'string' && raw.object
    ? { new: kind, object: raw.object }
    : { new: kind };
}

/**
 * Feature entries, deep links and the skill picker share the same checks.
 */
export function canStart(kind: SkillKind, session: Session): boolean {
  return (
    session.agentAvailable === true &&
    canMutate(session) &&
    (kind !== 'job' || session.jobsAvailable === true)
  );
}
