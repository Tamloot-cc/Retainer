import { automationStatusInput, type Session } from '@retainer/shared';
import { canMutate } from '../../api/client.js';

/** What a feature page's New entry starts in the chat (chat-builds.md §5.2). */
export type StarterKind = 'dashboard' | 'view' | 'automation';

/** The chat index's search: `/chat?new=view&object=company`. */
export type ChatsSearch = { new?: StarterKind; object?: string; setup?: string };

const KINDS: readonly StarterKind[] = ['dashboard', 'view', 'automation'];

export function validateChatsSearch(raw: Record<string, unknown>): ChatsSearch {
  const kind = KINDS.find((k) => k === raw.new);
  if (!kind) return {};
  const setup = automationStatusInput.shape.requestId.safeParse(raw.setup);
  if (kind === 'automation' && setup.success) return { new: kind, setup: setup.data };
  return kind === 'view' && typeof raw.object === 'string' && raw.object
    ? { new: kind, object: raw.object }
    : { new: kind };
}

/**
 * Feature entries, deep links and the skill picker share the same checks.
 */
export function canStart(kind: StarterKind, session: Session): boolean {
  return (
    session.agentAvailable === true &&
    canMutate(session) &&
    (kind !== 'automation' || session.jobsAvailable === true || session.voiceAvailable === true)
  );
}
