import type { Actor, WorkspaceBindingsInput } from '@retainer/shared';
import { CALENDAR_ENTRY_TYPE_ID } from '@retainer/shared';
import type { StaffBinding } from '../db/platform-admin.js';
import type { ApiKeyScope } from '../db/schema.js';
import type { Tx } from '../db/tx.js';
import { AppError, notFound } from '../errors.js';
import { seedWorkspaceProfile } from '../memory/profiles.js';
import { runSchemaChange, type SchemaChangeResult, SYSTEM_ACTOR } from '../schema-engine/engine.js';
import { STARTER_WORKSPACE_BINDINGS } from './base.js';
import { definitionsFor } from './definitions.js';
import { getTemplate, TEMPLATE_NAMES, templateOperations } from './index.js';
import type { Template } from './types.js';

export async function seedWorkspace(tx: Tx, workspaceId: string): Promise<void> {
  const definitions = definitionsFor();
  const [storage] = await tx<{ calendars: boolean; recordings: boolean }[]>`
    select to_regclass('public.calendar_entries') is not null as calendars,
      to_regclass('public.recording_settings') is not null as recordings`;
  // Workspaces created before the calendar migration are upgraded once storage is available.
  const operations = storage?.calendars
    ? definitions.operations
    : definitions.operations.filter(
        (op) => op.op !== 'create_object' || op.object.universalId !== CALENDAR_ENTRY_TYPE_ID,
      );
  const result = await runSchemaChange(tx, {
    workspaceId,
    actor: SYSTEM_ACTOR,
    scopes: [],
    operations,
    reason: 'Internal workspace types',
    owner: 'system',
    trusted: true,
  });
  if (result.status !== 'applied' && result.status !== 'unchanged') {
    throw new AppError(409, 'seed_not_applied', `internal workspace types were ${result.status}`);
  }
  await seedWorkspaceProfile(tx, workspaceId, SYSTEM_ACTOR);
  if (storage?.recordings) {
    await tx`insert into recording_settings (workspace_id, enabled, updated_by)
      values (${workspaceId}, true, ${tx.json(SYSTEM_ACTOR)})`;
  }
  await tx`update workspaces set definitions_digest = ${storage?.calendars ? definitions.digest : null} where id = ${workspaceId}`;
}

/** Starter's bindings, plus the LinkedIn slot when the template (or one it extends) has the field. */
function templateBindings(template: Template): WorkspaceBindingsInput {
  let linkedin: string | undefined;
  for (
    let t: Template | undefined = template;
    t && !linkedin;
    t = t.extends ? getTemplate(t.extends) : undefined
  )
    linkedin = t.contactLinkedIn;
  return linkedin
    ? {
        ...STARTER_WORKSPACE_BINDINGS,
        contact: { ...STARTER_WORKSPACE_BINDINGS.contact, linkedin },
      }
    : STARTER_WORKSPACE_BINDINGS;
}

export async function applyTemplate(
  tx: Tx,
  input: {
    workspaceId: string;
    actor: Actor;
    scopes: readonly ApiKeyScope[];
    name: string;
    trusted?: boolean;
    staff?: StaffBinding;
  },
): Promise<SchemaChangeResult> {
  const template = getTemplate(input.name);
  if (!template) {
    throw notFound(`template "${input.name}"`, { templates: [...TEMPLATE_NAMES] });
  }
  return runSchemaChange(tx, {
    workspaceId: input.workspaceId,
    actor: input.actor,
    ...(input.staff ? { staff: input.staff } : {}),
    scopes: input.scopes,
    operations: templateOperations(template),
    workspaceBindings: templateBindings(template),
    reason: `Template ${template.name} v${template.version}`,
    template: { name: template.name, version: template.version },
    owner: 'workspace',
    trusted: input.trusted,
  });
}
