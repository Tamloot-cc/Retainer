import type { RoutineDetail } from '@retainer/shared';
import { useMutation } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { newChat } from '../agent/first-message.js';
import { pausedText } from './model.js';

/**
 * The first message of an "Edit with the agent" chat (routines-in-chat spec
 * §6): the routine's ID, its description, and why it paused when it did.
 * The agent reads the rest with `get_routine`.
 */
export function editRoutineMessage(
  routine: Pick<
    RoutineDetail,
    'id' | 'name' | 'description' | 'status' | 'pausedReason' | 'activeVersion' | 'versions'
  >,
) {
  const current =
    routine.activeVersion ?? routine.versions.find(({ state }) => state === 'proposed');
  const target = { id: routine.id, expectedVersionId: routine.activeVersion?.id ?? null };
  const definition = current && {
    manifest: current.manifest,
    code: current.code,
    summary: current.summary,
    report: current.report,
    flow: current.flow,
  };
  const context = JSON.stringify({ target, ...(definition && { definition }) }, null, 2);
  const paused = routine.status === 'paused' ? pausedText(routine) : null;
  return [
    `I'd like to change my routine "${routine.name}" (ID ${routine.id}). Read it with get_routine, then ask me what to change and draft a new version of it.`,
    `What it is meant to do: ${routine.description}`,
    context.length < 80_000 ? context : JSON.stringify({ target }),
    ...(paused ? [`It needs attention: ${paused}`] : []),
  ].join('\n\n');
}

/**
 * Opens a web chat with the agent, with a first message: **Edit with the
 * agent**. A new routine starts at the chat's starter (chat-builds.md §5.2).
 */
export function useRoutineChat() {
  const navigate = useNavigate();
  return useMutation({
    mutationFn: (text?: string) => newChat(text),
    onSuccess: (chat) => void navigate({ to: '/chat/$id', params: { id: chat.id } }),
  });
}
