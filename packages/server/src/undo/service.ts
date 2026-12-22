import type { Undone } from '@retainer/shared';
import type { Automations } from '../automations/service.js';
import type { BuildSurface } from '../builds/service.js';
import type { Caller } from '../caller.js';
import { undoDashboardChange } from '../dashboards/service.js';
import type { Sql } from '../db/client.js';
import { findSavedUndo } from '../db/saved-undo.js';
import { inWorkspace } from '../db/tx.js';
import { AppError } from '../errors.js';
import { admitCaller } from '../extension-runtime/admission.js';
import { undoViewChange } from '../views/service.js';

/**
 * The one way to undo what an agent did (agent-trust spec 6): `undo.id` from
 * any result goes here, and the feature that made the change takes it back.
 */
export async function undoChange(
  { sql, automations }: { sql: Sql; automations?: Automations | undefined },
  caller: Caller,
  surface: BuildSurface,
  id: string,
): Promise<Undone> {
  const saved = await inWorkspace(sql, caller.workspaceId, async (tx) => {
    await admitCaller(tx, caller, true);
    return findSavedUndo(tx, caller.workspaceId, id);
  });
  if (saved) {
    const undo = saved.kind === 'view' ? undoViewChange : undoDashboardChange;
    const ran = await undo(sql, caller, saved);
    const what = saved.before
      ? saved.after
        ? 'is back to the version before the last change'
        : 'is restored, with its old link'
      : 'is removed';
    return {
      undone: true,
      kind: saved.kind,
      id: saved.item_id,
      summary: ran ? `“${saved.name}” ${what}.` : 'Already undone.',
    };
  }
  const nothing = () =>
    new AppError(
      404,
      'nothing_to_undo',
      'There is no change to undo with this ID. It may be older than 30 days, or the item was changed again since.',
      { id },
    );
  if (!automations) throw nothing();
  const { summary } = await automations.undo(caller, surface, id).catch((error: unknown) => {
    throw error instanceof AppError && error.status === 404 ? nothing() : error;
  });
  return { undone: true, kind: 'automation', id, summary };
}
