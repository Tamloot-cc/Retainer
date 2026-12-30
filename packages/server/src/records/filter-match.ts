import type { JobRecordFilter } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import type { CompiledSchema } from '../schema/compiled.js';
import { mapFilter } from './plan-data.js';
import { matchingRecords } from './query.js';

/**
 * Whether one live record matches a filter keyed by field key, as it is now.
 * A deleted record never matches. Throws when the filter no longer fits the
 * record's object, as after a field it names was retired.
 */
export async function recordMatchesFilter(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  recordId: string,
  filter: JobRecordFilter,
) {
  const [record] = await tx<{ object_type_id: string }[]>`select object_type_id from records
    where workspace_id=${workspaceId} and id=${recordId} and deleted_at is null`;
  if (!record) return false;
  const object = schema.objectsById.get(record.object_type_id);
  if (!object || !schema.visibleObjectIds.includes(object.id))
    throw new AppError(422, 'invalid_filter', 'the filter names an unavailable record type');
  const where = matchingRecords(
    tx,
    workspaceId,
    schema,
    object,
    { filter: mapFilter(object, filter, 'name') },
    'source',
  );
  const [row] = await tx`select 1 from records r where ${where} and r.id=${recordId}`;
  return !!row;
}
