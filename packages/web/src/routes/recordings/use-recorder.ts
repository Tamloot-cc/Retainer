import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import type { Session as WebSession } from '@retainer/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useSyncExternalStore } from 'react';
import { useAccount } from '../../accounts/context.js';
import { api, canMutate } from '../../api/client.js';
import type { ShellRecorder } from '../../ui/shell.js';
import { outstandingRecordings, RECORDINGS_TITLE, recordingsMark } from './parts.js';
import { existingRecorder, isCapturing, recorderFor } from './recorder.js';

/**
 * The recorder a member has in a workspace, shared by the sidebar's
 * Recordings link and the Recordings page (recording spec §12).
 */

const configKey = (workspace: string) => [workspace, 'recordings', 'config'] as const;
export const recordingListKey = (workspace: string) => [workspace, 'recordings', 'list'] as const;
export const recordingMineKey = (workspace: string) => [workspace, 'recordings', 'mine'] as const;
/** Whose recordings these are on this browser (§12): never another member's. */
export const recordingOwner = (session: WebSession) => `${session.actor.type}:${session.actor.id}`;

const MARK_WORDS = {
  recording: {
    label: msg({ message: 'Recording', context: 'recording status' }),
    description: msg`Recording now`,
  },
  busy: { label: msg`Processing`, description: msg`A recording is being processed` },
  failed: { label: msg`Needs attention`, description: msg`A recording needs attention` },
};

/** Whether the workspace records, read once a session; shared by Settings. */
export function useRecordingConfig(workspace: string, enabled = true) {
  return useQuery({
    queryKey: configKey(workspace),
    queryFn: ({ signal }) => api.recordingConfig(signal),
    enabled,
    retry: false,
    staleTime: 60_000,
  });
}

const noSubscribe = () => () => {};
/** One object, so the snapshot stays equal between renders. */
const IDLE = { phase: 'idle' } as const;
const idle = () => IDLE;
const NONE: never[] = [];
const none = () => NONE;
const no = () => false;

/** The member's recorder here, or none when they cannot record and have nothing saved. */
export function useRecorder(session: WebSession) {
  const workspace = session.workspace.id;
  const owner = recordingOwner(session);
  // Platform staff look in with an admin's scopes, but recordings belong to members.
  const staff = !!useAccount()?.staff;
  const allowed = canMutate(session) && !staff;
  const config = useRecordingConfig(workspace, allowed);
  const usable = allowed && !!config.data?.available && !!config.data.enabled;
  // Turning Recording off blocks new starts. A recording under way keeps its
  // Stop, and recordings saved on this device are still sent and finished.
  const kept =
    allowed && config.data?.available
      ? recorderFor(workspace, owner, config.data.limits)
      : existingRecorder(workspace, owner);
  const live = useSyncExternalStore(kept?.subscribe ?? noSubscribe, kept?.snapshot ?? idle);
  const waiting = useSyncExternalStore(kept?.subscribe ?? noSubscribe, kept?.sessions ?? none);
  const finishing = useSyncExternalStore(kept?.subscribe ?? noSubscribe, kept?.finishing ?? no);
  const recorder = usable || isCapturing(live) || finishing || waiting.length ? kept : undefined;
  return { allowed, config, usable, kept, recorder, live, waiting, finishing };
}

/** What the shell needs for the Recordings link, or undefined when the member cannot record here. */
export function useRecorderLink(session: WebSession): ShellRecorder | undefined {
  const { i18n } = useLingui();
  const client = useQueryClient();
  const workspace = session.workspace.id;
  const { kept, recorder, live, finishing } = useRecorder(session);
  // The shell stays mounted, so it is the one that keeps sending saved audio.
  useEffect(() => kept?.run(), [kept]);
  // Once a stopped recording is sealed the server lists it: ask then, not at the next poll.
  useEffect(() => {
    if (!finishing) return;
    return () => {
      void client.invalidateQueries({ queryKey: recordingMineKey(workspace) });
      void client.invalidateQueries({ queryKey: recordingListKey(workspace) });
    };
  }, [client, workspace, finishing]);
  // The mark follows the member's own outstanding recordings, however old.
  const mine = useQuery({
    queryKey: recordingMineKey(workspace),
    queryFn: ({ signal }) =>
      outstandingRecordings((before) =>
        api.recordings({ outstanding: true, limit: 200, ...(before ? { before } : {}) }, signal),
      ),
    enabled: !!recorder,
    refetchInterval: (query) =>
      recordingsMark(query.state.data?.recordings ?? []) === 'busy' ? 5000 : 60_000,
  });
  if (!recorder) return undefined;
  const mark = isCapturing(live)
    ? 'recording'
    : (recordingsMark(mine.data?.recordings ?? []) ?? (finishing ? 'busy' : null));
  const words = mark ? MARK_WORDS[mark] : undefined;
  return {
    mark,
    label: i18n._(RECORDINGS_TITLE),
    markLabel: words && i18n._(words.label),
    markDescription: words && i18n._(words.description),
  };
}
