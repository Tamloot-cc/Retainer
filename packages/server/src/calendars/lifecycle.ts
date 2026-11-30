import type { Actor } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import {
  disconnectConnection as disconnect,
  disconnectMemberConnections as disconnectMember,
  freezeCalendarCopies,
} from '../extension-runtime/connections.js';
import { getSchema } from '../schema/compiled.js';
import { projectMeeting } from './provider.js';

function reproject(tx: Tx, workspaceId: string, actor: Actor) {
  return async (keys: string[]) => {
    if (!keys.length) return;
    const schema = await getSchema(tx, workspaceId);
    for (const key of keys)
      await projectMeeting(tx, { actor, schema, workspaceId, confidenceThreshold: 1 }, key);
  };
}

const calendarService: Actor = { type: 'system', id: 'retainer' };

export function disconnectConnection(tx: Tx, workspace: string, id: string) {
  return disconnect(tx, workspace, id, reproject(tx, workspace, calendarService));
}

export function disconnectMemberConnections(tx: Tx, workspace: string, owner: string) {
  return disconnectMember(tx, workspace, owner, reproject(tx, workspace, calendarService));
}

export async function disconnectResourceCalendars(tx: Tx, workspace: string, installation: string) {
  const calendars = await tx<{ id: string }[]>`update calendars set state='disconnected'
    where workspace_id=${workspace} and installation_id=${installation}
      and kind='resource' and state<>'disconnected' returning id`;
  const keys = await freezeCalendarCopies(
    tx,
    workspace,
    calendars.map(({ id }) => id),
  );
  await reproject(tx, workspace, calendarService)(keys);
}
