import type { BuildContext } from '@retainer/sdk';
import { useEffect, useRef } from 'react';
import { useWorkspace } from './client.js';

type SavedFeature = 'dashboard' | 'view';
type Event =
  | { event: 'preview'; feature: SavedFeature | 'routine'; build: BuildContext; hasIssues: boolean }
  | { event: 'open'; feature: SavedFeature; visitId: string; targetId: string; hasIssues: boolean };

function send(workspace: string, event: Event) {
  void fetch('/v1/feature-activity', {
    method: 'POST',
    credentials: 'same-origin',
    priority: 'low',
    keepalive: true,
    headers: {
      'Content-Type': 'application/json',
      'X-Retainer-Client': 'web',
      'X-Retainer-Workspace': workspace,
    },
    body: JSON.stringify(event),
  }).catch(() => {});
}

export function useDraftPreview(
  feature: SavedFeature | 'routine',
  build: BuildContext | undefined,
  ready: boolean,
  hasIssues = false,
) {
  const { session } = useWorkspace();
  const workspace = session.workspace.id;
  const chatId = build?.chatId;
  const draftKey = build?.draftKey;
  const sent = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!ready || !chatId || !draftKey) return;
    const key = `${workspace}:${chatId}:${draftKey}`;
    if (sent.current === key) return;
    sent.current = key;
    send(workspace, { event: 'preview', feature, build: { chatId, draftKey }, hasIssues });
  }, [workspace, feature, chatId, draftKey, ready, hasIssues]);
}

export function useSavedFeatureOpen(
  feature: SavedFeature,
  targetId: string | undefined,
  hasIssues: boolean,
) {
  const { session } = useWorkspace();
  const workspace = session.workspace.id;
  const current = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!targetId) {
      current.current = undefined;
      return;
    }
    const key = `${workspace}:${targetId}`;
    if (current.current === key || !globalThis.crypto?.randomUUID) return;
    current.current = key;
    send(workspace, { event: 'open', feature, visitId: crypto.randomUUID(), targetId, hasIssues });
  }, [workspace, feature, targetId, hasIssues]);
}
