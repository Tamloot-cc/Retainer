import {
  type AgentDefinition,
  FieldValueError,
  type JobRecordFilter,
  type SchemaIssue,
  validateFieldValue,
} from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { type CompiledObject, type CompiledSchema, compileSchema } from '../schema/compiled.js';
import type { SchemaState } from '../schema/types.js';
import { mapFilter } from './plan-data.js';
import { matchingRecords } from './query.js';

/** A trigger or rule filter that no longer fits the schema (jobs-upgrade §7.1). */
export const invalidJobFilter = (message: string) => new AppError(422, 'invalid_filter', message);

export const isInvalidFilter = (error: unknown): error is AppError =>
  error instanceof AppError && error.code === 'invalid_filter';

/** The visible object a trigger or rule names, or a 422. */
export function jobFilterObject(schema: CompiledSchema, objectTypeId: string): CompiledObject {
  const object = schema.objectsById.get(objectTypeId);
  if (!object || !schema.visibleObjectIds.includes(object.id))
    throw invalidJobFilter('the filter names an unavailable record type');
  return object;
}

/**
 * The `where` clause over `records r` for a filter keyed by field key, as
 * `records.query` reads it. Throws `invalid_filter` when it does not compile.
 */
export function jobFilterClause(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  object: CompiledObject,
  filter: JobRecordFilter | undefined,
) {
  try {
    return matchingRecords(
      tx,
      workspaceId,
      schema,
      object,
      filter ? { filter: mapFilter(object, filter, 'name') } : {},
      'source',
    );
  } catch (error) {
    if (error instanceof AppError && error.status < 500)
      throw invalidJobFilter(`the filter does not fit ${object.name}: ${error.message}`);
    throw error;
  }
}

/** What an agent's stop rule, record action and triggers name that the schema does not have. */
export function agentIssues(
  tx: Tx,
  ws: string,
  schema: CompiledSchema,
  definition: AgentDefinition,
) {
  const issues: SchemaIssue[] = [];
  function check(
    path: string,
    source?: {
      objectTypeId: string;
      filter?: JobRecordFilter | undefined;
      fieldKey?: string | undefined;
      enteredValue?: unknown;
    },
  ) {
    if (!source) return;
    try {
      const object = jobFilterObject(schema, source.objectTypeId);
      const field = object.activeFields.find(({ key }) => key === source.fieldKey);
      if (source.fieldKey && !field)
        issues.push({
          path: `${path}.fieldKey`,
          message: `Missing watched field ${source.fieldKey}`,
        });
      if (field && source.enteredValue != null) {
        try {
          validateFieldValue(field, source.enteredValue);
        } catch (error) {
          if (!(error instanceof FieldValueError)) throw error;
          issues.push({ path: `${path}.enteredValue`, message: `${field.name} ${error.message}` });
        }
      }
      if (source.filter) jobFilterClause(tx, ws, schema, object, source.filter);
    } catch (error) {
      if (!isInvalidFilter(error)) throw error;
      issues.push({ path, message: error.message });
    }
  }
  check('stop', definition.stop);
  check('recordAction', definition.recordAction);
  for (const { name, on } of definition.triggers ?? []) {
    if (on.kind === 'record_change') check(`trigger ${name}`, on);
    if (on.kind === 'schedule') check(`schedule ${name}`, on.records);
  }
  return issues;
}

/** What a schema change newly breaks: an error for an agent that is on, a warning for a paused one. */
export async function checkAgents(tx: Tx, ws: string, current: SchemaState, desired: SchemaState) {
  const agents = await tx<
    { id: string; name: string; definition: AgentDefinition; status: string }[]
  >`
    select p.id,p.status,v.name,v.definition from job_plans p join job_plan_versions v
      on v.workspace_id=p.workspace_id and v.id=p.active_version_id
    where p.workspace_id=${ws} and p.kind='agent' and p.status in ('active','paused') order by p.id`;
  if (!agents.length) return { errors: [], warnings: [] };
  const before = compileSchema(current, 0);
  const after = compileSchema({ objects: desired.objects.filter((o) => o.id) }, 0);
  const warnings: SchemaIssue[] = [];
  const errors: SchemaIssue[] = [];
  for (const { id, name, definition, status } of agents) {
    const broken = new Set(agentIssues(tx, ws, before, definition).map((i) => i.path));
    for (const issue of agentIssues(tx, ws, after, definition)) {
      if (broken.has(issue.path)) continue;
      const paused = status === 'paused';
      (paused ? warnings : errors).push({
        path: `agents.${id}.${issue.path}`,
        requirement: paused ? 'paused_agent' : 'active_agent',
        message: `${paused ? 'Paused agent' : 'Agent'} "${name}" (${id}), ${issue.path}. ${issue.message}. Update the agent version or restore the referenced schema before ${paused ? 'turning it on' : 'applying this change'}.`,
      });
    }
  }
  return { errors, warnings };
}
