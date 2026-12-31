import type { Actor, AgentChange } from '@retainer/shared';
import { liveJobMember } from '../assignment-runtime/authority.js';
import { recentSavedChanges } from '../db/saved-undo.js';
import type { Tx } from '../db/tx.js';

/** The agent's own name. Its actor also says whom it works for, which the reader knows. */
export const agentName = (origin: Actor, person: string | null) => {
  const name = (origin.type === 'agent' ? origin.name : origin.via) || 'Your agent';
  const suffix = ` for ${person}`;
  return person && name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
};
/** Members the runtime may name: the workspace's own. */
export const personName = async (tx: Tx, workspaceId: string, userId: string) =>
  (await liveJobMember(tx, workspaceId, userId))?.user_name ?? null;

/** Views and dashboards this person's agents saved or deleted in the last seven days, newest first. */
export async function savedAgentChanges(
  tx: Tx,
  workspaceId: string,
  ownerId: string,
): Promise<AgentChange[]> {
  const rows = await recentSavedChanges(tx, workspaceId, ownerId);
  if (!rows.length) return [];
  const person = await personName(tx, workspaceId, ownerId);
  const [ws] = await tx<{ slug: string }[]>`select slug from workspaces where id=${workspaceId}`;
  return rows.map((row) => ({
    kind: row.kind,
    id: row.id,
    title: row.name,
    summary: null,
    agent: agentName(row.actor, person),
    at: row.at.toISOString(),
    live: false,
    change: row.created ? 'created' : row.deleted ? 'deleted' : 'edited',
    undo: row.undone ? null : { id: row.id },
    undone: row.undone,
    path:
      // It exists unless this change deleted it, or created it and was undone.
      row.kind === 'dashboard' && !(row.undone ? row.created : row.deleted)
        ? `/app/w/${encodeURIComponent(ws?.slug ?? '')}/dashboards/${row.item_id}`
        : null,
  }));
}
