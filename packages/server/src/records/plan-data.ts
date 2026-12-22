import {
  aggregateOps,
  filterOperatorsFor,
  isMemberSet,
  isReservedJobName,
  type JobSdkFilter,
  type JobSdkObject,
  type JobSdkRecord,
  type PresentedRecord,
  SORTABLE_TYPES,
  writeRules,
} from '@retainer/shared';
import { AppError } from '../errors.js';
import type { CompiledObject, CompiledSchema } from '../schema/compiled.js';
import type { FieldState } from '../schema/types.js';
import { builtInNames } from './query.js';

/** The workspace's objects as plan code sees them: fields by key (§4.4). */
export function describeObjects(schema: CompiledSchema): JobSdkObject[] {
  const objects: JobSdkObject[] = [];
  for (const object of schema.objectsByName.values()) {
    if (isReservedJobName(object.name)) continue;
    objects.push({
      name: object.name,
      universalId: object.state.universalId,
      label: object.state.labelSingular,
      description: object.state.description,
      isEvent: object.isEvent,
      fields: object.activeFields.map((field) => {
        const target = field.settings.targetObjectId
          ? schema.objectsByUniversalId.get(field.settings.targetObjectId)?.name
          : undefined;
        return {
          key: field.key,
          name: field.name,
          label: field.label,
          type: field.type,
          description: field.description,
          filterable: field.isFilterable,
          // What the API takes, from the same rules its validators use.
          operators: field.isFilterable ? [...filterOperatorsFor(field)] : [],
          sortable: field.isFilterable && SORTABLE_TYPES.includes(field.type),
          aggregates: aggregateOps(field),
          nullable: field.isNullable,
          ...writeRules(field),
          ...(field.settings.options
            ? { options: field.settings.options.map((o) => o.value) }
            : {}),
          ...(field.type === 'relation'
            ? {
                ...(target ? { target } : {}),
                many: field.settings.relationCardinality !== 'many_to_one',
              }
            : {}),
          ...(field.type === 'member' ? { many: isMemberSet(field) } : {}),
          ...(field.settings.isInverse ? { readOnly: true } : {}),
        };
      }),
    });
  }
  return objects.sort((a, b) => a.name.localeCompare(b.name));
}

/** A record as plan code sees it: values by field key (§4.4). */
export function keyed(schema: CompiledSchema, record: PresentedRecord): JobSdkRecord {
  const object = schema.objectsByName.get(record.object);
  const values: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(record.fields)) {
    const field = object?.fieldsByName.get(name);
    values[field?.key ?? name] = value;
  }
  // The generated types say every field is present (`T | null`), so a value
  // never written reads as null and a relation with no members as [], not
  // as a missing property.
  for (const field of object?.activeFields ?? []) {
    if (Object.hasOwn(values, field.key)) continue;
    const many =
      isMemberSet(field) ||
      (field.type === 'relation' && field.settings.relationCardinality !== 'many_to_one');
    values[field.key] = many ? [] : null;
  }
  return {
    ...values,
    id: record.id,
    object: record.object,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.event
      ? {
          occurredAt: record.event.occurredAt,
          participants: record.event.participants.matched.map((p) => p.recordId),
          about: record.event.about,
        }
      : {}),
    // A calendar entry is read with the people and records it is attached to (jobs-upgrade §9.1).
    ...(record.calendar
      ? {
          participants: record.calendar.participants.matched.map((p) => p.recordId),
          about: record.calendar.about,
        }
      : {}),
  };
}

/** A field by key or API name. */
export function fieldFor(object: CompiledObject, ref: string): FieldState | undefined {
  return object.activeFields.find((field) => field.key === ref) ?? object.fieldsByName.get(ref);
}

/**
 * A filter's field references moved between keys and names: the manifest
 * stores keys, so a rename does not break it; the record query takes names.
 */
export function mapFilter(
  object: CompiledObject,
  filter: JobSdkFilter,
  to: 'key' | 'name',
  depth = 0,
): JobSdkFilter {
  if (depth > 8) throw new AppError(422, 'invalid_filter', 'filters nest at most 8 levels deep');
  if (!filter || typeof filter !== 'object' || Array.isArray(filter))
    throw new AppError(422, 'invalid_filter', 'a filter is an object of field conditions');
  const out: JobSdkFilter = {};
  for (const [ref, condition] of Object.entries(filter)) {
    if (ref === 'and' || ref === 'or') {
      if (!Array.isArray(condition))
        throw new AppError(422, 'invalid_filter', `${ref} takes an array of filters`);
      out[ref] = condition.map((child) => mapFilter(object, child as JobSdkFilter, to, depth + 1));
    } else if (ref === 'not') out.not = mapFilter(object, condition as JobSdkFilter, to, depth + 1);
    else if (builtInNames(object).includes(ref)) out[ref] = condition;
    else {
      const field = fieldFor(object, ref);
      if (!field)
        throw new AppError(422, 'unknown_field', `${object.name} has no field "${ref}"`, {
          field: ref,
        });
      out[to === 'key' ? field.key : field.name] = condition;
    }
  }
  return out;
}
