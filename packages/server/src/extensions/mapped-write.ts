import { bindingKeySchema } from '@retainer/extension';
import { type ExtensionRunFieldStatus, normalizeDomain, normalizeEmail } from '@retainer/shared';
import { z } from 'zod';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, type Tx } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import {
  eligibleField,
  type StoredBindingPlan,
  visibleObject,
} from '../extension-runtime/bindings.js';
import { degradeInstallation } from '../extension-runtime/lifecycle.js';
import { withWrite } from '../records/service.js';
import { prepareValues } from '../records/values.js';
import { type LockedRecord, writeFields } from '../records/write.js';
import type { CompiledObject } from '../schema/compiled.js';
import type { FieldState } from '../schema/types.js';
import type { ExtensionCatalog } from './catalog.js';

export const mappedWriteSchema = z.strictObject({
  recordId: z.uuid(),
  binding: bindingKeySchema,
  /** The normalized lookup value the run used, checked against the record's current one. */
  lookup: z.string().min(1).max(2048).optional(),
  expectedUpdatedAt: z.iso.datetime({ offset: true }).optional(),
  /** Only outputs the run has a valid value for. */
  values: z.record(bindingKeySchema, z.json()),
  observedAt: z.iso.datetime({ offset: true }).optional(),
  /**
   * How certain the run is, from 0 to 1 (model calls spec 5). Below the
   * workspace's threshold the values wait for review. Agent actors only.
   */
  confidence: z.number().min(0).max(1).optional(),
});
export type MappedWriteInput = z.infer<typeof mappedWriteSchema>;

export type MappedWriteResult = {
  outcome: 'applied' | 'skipped';
  reason?: 'record_deleted' | 'record_merged' | 'lookup_changed' | 'nothing_to_fill';
  fields: Record<string, ExtensionRunFieldStatus>;
};

/** The record as it is, without following a merge to its survivor. */
async function lockExact(tx: Tx, workspaceId: string, id: string) {
  const [row] = await tx<LockedRecord[]>`
    select id, object_type_id, data, updated_at, deleted_at, merged_into_id from records
    where id = ${id} and workspace_id = ${workspaceId}
    for no key update`;
  return row;
}

/** The lookup value of a record, normalized the way the run normalized it. */
function currentLookup(field: FieldState, value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (field.type === 'links') {
    const url = (value as { primary?: { url?: unknown } | null }).primary?.url;
    return typeof url === 'string' ? normalizeDomain(url) : null;
  }
  if (field.type === 'emails') {
    const email = (value as { primary?: unknown }).primary;
    return typeof email === 'string' ? normalizeEmail(email) : null;
  }
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/**
 * The fill-only mapped write (spec 3.5). Under the schema, installation and
 * record locks it resolves the approved mapping, checks that the exact record
 * is live and still has the looked-up value, and writes only targets that have
 * no value and were not explicitly cleared. Replays find their targets filled
 * and write nothing, so the endpoint is idempotent without a key.
 */
export async function mappedWrite(
  sql: Sql,
  catalog: ExtensionCatalog,
  caller: Caller,
  input: MappedWriteInput,
): Promise<MappedWriteResult> {
  const run = caller.run;
  if (!run) throw forbidden('this endpoint requires a live run credential');
  const confidence = input.confidence ?? 1;
  // Review by confidence belongs to agent writes (records/winner.ts), so a
  // number that would do nothing is refused rather than accepted.
  if (confidence < 1 && caller.actor.type !== 'agent')
    throw new AppError(
      422,
      'validation_failed',
      'confidence below 1 needs an installation granted the agent actor',
    );
  try {
    return await withWrite(sql, caller, async (tx, context) => {
      const [installation] = await tx<
        { bindings: StoredBindingPlan | null }[]
      >`select bindings from extension_installations where id = ${run.installationId}`;
      if (!installation) throw notFound('extension installation');
      const release = catalog.forRun(run);
      const fn = release.manifest.functions.find((entry) => entry.universalId === run.functionId);
      if (fn?.mappedWrite !== input.binding)
        throw forbidden('this function may not write to this binding');
      const destination = installation.bindings?.destinations[input.binding];
      const declaration = installation.bindings?.declarations.find(
        (entry) => entry.key === input.binding,
      );
      for (const key of Object.keys(input.values)) {
        if (!declaration?.fields.some((rule) => rule.key === key && !rule.lookup))
          throw new AppError(422, 'bindings_invalid', `Unknown writable output ${key}.`);
      }
      const nothing = { outcome: 'skipped', reason: 'nothing_to_fill', fields: {} } as const;
      if (declaration && !destination) return nothing;
      const object = context.schema.objectsByUniversalId.get(destination?.objects[0] ?? '');
      if (!destination || !declaration || !object || !visibleObject(object.state, declaration))
        throw new AppError(
          409,
          'binding_unavailable',
          'The approved write destination is unavailable.',
        );
      const targets = new Map<string, FieldState>();
      const used = new Set<string>();
      const lookup = declaration.fields.find((field) => field.lookup);
      const lookupId = lookup && destination.fields[lookup.key]?.id;
      for (const key of Object.keys(input.values)) {
        const rule = declaration.fields.find((field) => field.key === key);
        const target = destination.fields[key];
        if (!rule || !target || (rule.target && !installation.bindings?.destinations[rule.target]))
          continue;
        const field = object.activeFields.find((entry) => entry.universalId === target.id);
        if (!field || !eligibleField(field, rule) || used.has(target.id) || target.id === lookupId)
          throw new AppError(
            409,
            'binding_unavailable',
            `The destination for ${rule.label} is unavailable.`,
          );
        used.add(target.id);
        targets.set(key, field);
      }
      if (!targets.size || (lookup && !lookupId)) return nothing;
      const record = await lockExact(tx, caller.workspaceId, input.recordId);
      if (!record) throw notFound('record', { id: input.recordId });
      if (record.object_type_id !== object.id)
        throw new AppError(422, 'invalid_request', `record is not a ${object.name}`);
      const skip = (reason: MappedWriteResult['reason']): MappedWriteResult => ({
        outcome: 'skipped',
        ...(reason ? { reason } : {}),
        fields: {},
      });
      if (record.merged_into_id) return skip('record_merged');
      if (record.deleted_at) return skip('record_deleted');
      if (input.lookup !== undefined) {
        const field = object.activeFields.find((f) => f.universalId === lookupId);
        if (field?.status !== 'active')
          throw new AppError(
            409,
            'binding_unavailable',
            'The approved lookup field is unavailable.',
          );
        if (currentLookup(field, record.data[field.key]) !== input.lookup)
          return skip('lookup_changed');
      }
      const fields: MappedWriteResult['fields'] = {};
      const values: Record<string, unknown> = {};
      const outputOf = new Map<string, string>();
      // A held value isn't in records.data, so fill-only alone would see the
      // field as empty and add a second pending assertion. Under the record
      // lock, so concurrent runs see each other's.
      const empty = [...targets.values()]
        .filter((field) => !Object.hasOwn(record.data, field.key))
        .map((field) => field.id as string);
      const held = new Set(
        empty.length
          ? (
              await tx<{ field_id: string }[]>`
                select distinct field_id from field_assertions
                where record_id = ${record.id} and status = 'pending_review'
                  and field_id = any(${empty}::uuid[])
                  and actor->>'type' = ${caller.actor.type} and actor->>'id' = ${run.installationId}`
            ).map((row) => row.field_id)
          : [],
      );
      for (const [key, field] of targets) {
        const value = input.values[key];
        if (Object.hasOwn(record.data, field.key)) {
          fields[key] = record.data[field.key] === null ? 'cleared' : 'populated';
          continue;
        }
        if (held.has(field.id as string)) {
          fields[key] = 'pending_review';
          continue;
        }
        if (value === null)
          throw new AppError(422, 'validation_failed', 'mapped values cannot be null', {
            output: key,
          });
        values[field.name] = value;
        outputOf.set(field.name, key);
      }
      if (outputOf.size) {
        const writes = prepareValues(object as CompiledObject, values, 'update');
        const statuses = await writeFields(tx, context, object, record, writes, {
          confidence,
          ...(input.expectedUpdatedAt ? { expectedUpdatedAt: input.expectedUpdatedAt } : {}),
          ...(input.observedAt ? { observedAt: new Date(input.observedAt) } : {}),
        });
        for (const [name, status] of Object.entries(statuses)) {
          const key = outputOf.get(name);
          if (key)
            fields[key] =
              status === 'superseded'
                ? 'populated'
                : status === 'pending_review'
                  ? status
                  : 'applied';
        }
      }
      if (targets.size) {
        // Commit dispositions with the write. Replays keep the first disposition for each field.
        // Only the run's trigger record is represented, even if a handler writes other records.
        const dispositions = Object.fromEntries(
          Array.from(targets, ([key, field]) => [field.id as string, fields[key]]),
        );
        await tx`update extension_attempts a
          set mapped_fields=${tx.json(dispositions)}::jsonb || coalesce(a.mapped_fields, '{}'::jsonb)
          from extension_jobs j
          where a.workspace_id=${caller.workspaceId} and a.job_id=j.id and j.id=${run.jobId}
          and a.attempt=j.attempt and a.fence=${run.fence}::bigint
          and (case j.trigger_kind
            when 'recordButton' then j.input->>'recordId'
            when 'change' then j.change_snapshot->>'record_id'
          end)=${record.id}`;
      }
      return outputOf.size
        ? { outcome: 'applied', fields }
        : { outcome: 'skipped', reason: 'nothing_to_fill', fields };
    });
  } catch (error) {
    // The run fails on a broken binding, and the admin sees it on the installation.
    // A member's run fails on their own connection instead.
    if (
      !run.connectionId &&
      error instanceof AppError &&
      ['schema_binding_conflict', 'binding_unavailable'].includes(error.code)
    )
      await inWorkspace(sql, caller.workspaceId, (tx) =>
        degradeInstallation(tx, { id: run.installationId, generation: run.generation }, error.code),
      );
    throw error;
  }
}
