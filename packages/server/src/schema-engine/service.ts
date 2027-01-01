import { type SchemaDescription, WORKSPACE_BINDING_REQUIREMENTS } from '@retainer/shared';
import { z } from 'zod';
import { type Caller, readPerson, seesMemberEmails } from '../caller.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, lockSchemaShared } from '../db/tx.js';
import { readWorkspace } from '../db/workspaces.js';
import { notFound } from '../errors.js';
import { admitCaller } from '../extension-runtime/admission.js';
import { readOnlyFieldsFor } from '../extension-runtime/owned-fields.js';
import { describeMembers } from '../records/members.js';
import { getSchema } from '../schema/compiled.js';
import { presentWorkspaceBindings, readWorkspaceBindings } from '../schema/workspace-bindings.js';
import { readTrust, trustConnection } from '../trust.js';
import { BUILT_INS, memoryBuiltIn } from './built-ins.js';
import { recheckSchemaRequest, runSchemaChange, type SchemaChangeResult } from './engine.js';
import { schemaOperationSchema, stripUniversalIds } from './operations.js';
import { presentSchema, presentValueFormats } from './present.js';

export type { SchemaDescription } from '@retainer/shared';

/**
 * describe_schema and GET /v1/schema: the workspace, its objects and fields,
 * and the built-in facts (5). With `objects`, only those: a large workspace's
 * whole schema is more than an agent needs to write one record.
 */
export async function describeSchema(
  sql: Sql,
  caller: Caller,
  { objects: names }: { objects?: readonly string[] | undefined } = {},
): Promise<SchemaDescription> {
  const { workspaceId } = caller;
  return inWorkspace(sql, workspaceId, async (tx) => {
    await lockSchemaShared(tx, workspaceId);
    await admitCaller(tx, caller, false, 'runtime');
    // An installation's own fields are read-only to everyone but it.
    const [workspace, schema, readOnly, bindings] = await Promise.all([
      readWorkspace(tx, workspaceId),
      getSchema(tx, workspaceId),
      readOnlyFieldsFor(tx, caller),
      readWorkspaceBindings(tx, workspaceId),
    ]);
    const unknown = names?.filter((name) => !schema.objectsByName.has(name)) ?? [];
    if (unknown.length)
      throw notFound(`object ${unknown.map((name) => `"${name}"`).join(', ')}`, {
        objects: [...schema.objectsByName.keys()],
      });
    const objects = presentSchema(schema, readOnly).filter(
      ({ nameSingular }) => !names || names.includes(nameSingular),
    );
    const holdMembers = objects.some(
      ({ fields, calendar }) =>
        fields.some(({ type }) => type === 'member') ||
        (calendar?.blocks && 'member' in calendar.blocks),
    );
    const members = holdMembers
      ? await describeMembers(tx, schema, {
          emails: seesMemberEmails(caller),
          person: readPerson(caller)?.id,
        })
      : {};
    const connection = trustConnection(caller);
    // Reading trust locks its row, which a read-only (maintenance) database refuses.
    const [mode] = connection
      ? await tx<{ readonly: boolean }[]>`
        select current_setting('transaction_read_only') = 'on' as readonly`
      : [];
    const trust = connection && !mode?.readonly ? await readTrust(tx, connection) : undefined;
    return {
      ...(connection &&
        !mode?.readonly && {
          canActForYourPerson: trust
            ? { allowed: true as const, role: trust.role }
            : { allowed: false as const },
        }),
      workspace: {
        id: workspace.id,
        name: workspace.name,
        slug: workspace.slug,
        templates: workspace.templates,
        initialized: workspace.initializedAt !== null,
        schemaVersion: schema.version,
      },
      workspaceBindings: {
        requirements: WORKSPACE_BINDING_REQUIREMENTS,
        current: presentWorkspaceBindings(schema, bindings),
      },
      objects,
      valueFormats: presentValueFormats(objects),
      ...members,
      builtIns: [
        ...BUILT_INS,
        memoryBuiltIn(
          caller.person && !caller.run && !caller.installation
            ? ['workspace', 'me']
            : ['workspace'],
        ),
      ],
    };
  });
}

const name = z.string().min(1).max(100);
export const workspaceBindingsInputSchema = z.strictObject({
  contact: z.strictObject({
    object: name,
    emails: name,
    phones: name,
    linkedin: name.optional(),
  }),
  conversation: z.strictObject({ object: name, notes: name }),
});
export const schemaChangeRequestSchema = z.strictObject({
  operations: z.array(schemaOperationSchema).max(100),
  workspaceBindings: workspaceBindingsInputSchema.optional(),
  reason: z.string().max(2000).optional(),
});
export type SchemaChangeRequestBody = z.infer<typeof schemaChangeRequestSchema>;

/** propose_schema_change and POST /v1/schema/changes: applied or proposed (3). */
export async function requestSchemaChange(
  sql: Sql,
  caller: Caller,
  body: SchemaChangeRequestBody,
): Promise<SchemaChangeResult> {
  return inWorkspace(sql, caller.workspaceId, async (tx) => {
    const result = await runSchemaChange(tx, {
      workspaceId: caller.workspaceId,
      actor: caller.actor,
      ...(caller.staff ? { staff: caller.staff } : {}),
      scopes: caller.scopes,
      // Universal IDs belong to code-defined schema, never to callers.
      operations: stripUniversalIds(body.operations),
      workspaceBindings: body.workspaceBindings,
      ...(body.reason ? { reason: body.reason } : {}),
    });
    await recheckSchemaRequest(tx, caller, result);
    return result;
  });
}
