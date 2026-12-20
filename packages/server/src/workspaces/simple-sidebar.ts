import {
  SIMPLE_SIDEBAR_TOOLS,
  type SimpleSidebarSelection,
  type SimpleSidebarSettings,
} from '@retainer/shared';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError, forbidden } from '../errors.js';
import { admitCaller } from '../extension-runtime/admission.js';
import { getSchema } from '../schema/compiled.js';
import { readWorkspaceBindings } from '../schema/workspace-bindings.js';

async function sidebarSettings(tx: Tx, workspaceId: string, selection?: SimpleSidebarSelection) {
  const [schema, bindings, rows] = await Promise.all([
    getSchema(tx, workspaceId),
    readWorkspaceBindings(tx, workspaceId),
    tx<{ selection: SimpleSidebarSelection | null }[]>`
      select settings->'simpleSidebar' as selection from workspaces where id=${workspaceId}`,
  ]);
  const saved = selection ?? rows[0]?.selection;
  const contactId = bindings?.contact.object;
  const objects = [...schema.objectsByName.values()]
    .filter((object) => object.state.class !== 'calendar')
    .map((object) => {
      const required = object.id === contactId;
      return {
        id: object.id,
        name: object.name,
        label: object.state.labelPlural,
        required,
        visible: required || !saved || saved.objectIds.includes(object.id),
      };
    });
  if (selection?.objectIds.some((id) => !objects.some((object) => object.id === id)))
    throw new AppError(
      422,
      'invalid_sidebar',
      'A selected list no longer exists. Reload the settings.',
    );
  return {
    tools: saved?.tools ?? [...SIMPLE_SIDEBAR_TOOLS],
    objects,
  } satisfies SimpleSidebarSettings;
}

export async function workspaceSimpleSidebar(sql: Sql, caller: Caller) {
  return inWorkspace(sql, caller.workspaceId, async (tx) => {
    await lockSchemaShared(tx, caller.workspaceId);
    await admitCaller(tx, caller);
    return sidebarSettings(tx, caller.workspaceId);
  });
}

export async function setWorkspaceSimpleSidebar(
  sql: Sql,
  caller: Caller,
  selection: SimpleSidebarSelection,
) {
  if (
    caller.run ||
    caller.installation ||
    caller.actor.type !== 'user' ||
    !caller.scopes.includes('admin')
  )
    throw forbidden('Only a workspace admin can change its Simple sidebar.');
  return inWorkspace(sql, caller.workspaceId, async (tx) => {
    await lockSchemaShared(tx, caller.workspaceId);
    await admitCaller(tx, caller, true);
    const settings = await sidebarSettings(tx, caller.workspaceId, selection);
    const saved = {
      tools: settings.tools,
      objectIds: settings.objects.filter((object) => object.visible).map((object) => object.id),
    };
    await tx`select retainer_set_workspace_simple_sidebar(${tx.json(saved)}::jsonb)`;
    return settings;
  });
}
