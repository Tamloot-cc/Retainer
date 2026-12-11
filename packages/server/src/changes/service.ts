import type { ExtensionManifest } from '@retainer/extension';
import { CALENDAR_ENTRY_TYPE_ID } from '@retainer/shared';
import type { Caller } from '../caller.js';
import { changeCursor, changePosition, overtaken, retainedFloor } from '../db/change-cursor.js';
import type { Sql } from '../db/client.js';
import type { Tx } from '../db/tx.js';
import { AppError, notFound } from '../errors.js';
import type { StoredBindingPlan } from '../extension-runtime/bindings.js';
import { withRead } from '../records/service.js';
import type { CompiledSchema } from '../schema/compiled.js';
import type { ChangeOperation } from './collect.js';

export type ChangeRow = {
  position: string;
  /** Null only for a schema-level change. */
  record_id: string | null;
  object_type_id: string;
  operation: ChangeOperation;
  field_keys: string[];
  related_record_ids: string[];
  origin_installation_id: string | null;
  cause: string[];
  merged_into_id: string | null;
};
export type FeedHead = { current: string; after: string };

/**
 * The committed head and the reader's start, read without locking the
 * counter, so a long feed read never blocks a writer. Writers allocate
 * positions under the counter's row lock and commit while holding it, so
 * every position at or below a committed head is already committed.
 */
export async function readHead(tx: Tx, workspace: string, cursor?: string): Promise<FeedHead> {
  const [counter] = await tx<
    { position: string; retained_after: string }[]
  >`select position::text,retained_after::text from change_counters where workspace_id=${workspace}`;
  const current = counter?.position ?? '0',
    floor = await retainedFloor(tx, workspace, current, counter?.retained_after ?? '0');
  const after = cursor !== undefined ? changePosition(workspace, cursor) : floor;
  if (BigInt(after) < BigInt(floor)) throw cursorExpired();
  if (BigInt(after) > BigInt(current))
    throw new AppError(400, 'invalid_cursor', 'change cursor is ahead of this workspace feed');
  return { current, after };
}

const cursorExpired = () =>
  new AppError(
    410,
    'cursor_expired',
    'change cursor expired; capture headCursor from a fresh feed page, rescan current records, then replay after that headCursor',
    { rescan: true },
  );

/** The live-run lookup `ExtensionCatalog.forRun` provides: 503 when this process lacks the release. */
export type RunReleases = {
  forRun(run: { registrationId: string; releaseDigest: string }): { manifest: ExtensionManifest };
};

export class Changes {
  constructor(private readonly sql: Sql) {}
  private async present(tx: Tx, schema: CompiledSchema, workspace: string, rows: ChangeRow[]) {
    const named = [
      ...new Set(
        rows.flatMap((r) => [
          ...(r.record_id ? [r.record_id] : []),
          ...r.related_record_ids,
          ...(r.merged_into_id ? [r.merged_into_id] : []),
        ]),
      ),
    ];
    const records = named.length
      ? await tx<
          { id: string; object_type_id: string }[]
        >`select id,object_type_id from records where id=any(${named}::uuid[]) and private_to_user is null and deleted_at is null and merged_into_id is null and object_type_id=any(${schema.visibleObjectIds}::uuid[])`
      : [];
    const visible = new Set(records.map((r) => r.id));
    const calendarType = schema.objectsByUniversalId.get(CALENDAR_ENTRY_TYPE_ID)?.id;
    const calendarRecords = rows.flatMap((row) =>
      row.record_id && row.object_type_id === calendarType ? [row.record_id] : [],
    );
    const calendarLinks = calendarRecords.length
      ? await tx<{ id: string; target: string | null }[]>`
        select m.record_id as id,l.record_id as target from calendar_meetings m
        left join event_links l on l.event_id=m.record_id and (l.link='about' or not m.private)
        where m.record_id=any(${calendarRecords}::uuid[])`
      : [];
    const currentCalendarLinks = new Map<string, Set<string>>();
    for (const { id, target } of calendarLinks) {
      const current = currentCalendarLinks.get(id) ?? new Set<string>();
      if (target) current.add(target);
      currentCalendarLinks.set(id, current);
    }

    // Tombstones and schema changes outlive their record or object type.
    const outlives = (r: ChangeRow) =>
      ['delete', 'merge', 'retract', 'schema'].includes(r.operation);
    const changes = rows
      .filter(
        (r) =>
          (schema.visibleObjectIds.includes(r.object_type_id) ||
            (outlives(r) &&
              schema.objectsById.has(r.object_type_id) &&
              !schema.objectsById.get(r.object_type_id)?.hidden)) &&
          (r.record_id === null
            ? r.operation === 'schema'
            : visible.has(r.record_id) || outlives(r)),
      )
      .map((r) => ({
        cursor: changeCursor(workspace, r.position),
        recordId: r.record_id,
        objectTypeId: r.object_type_id,
        operation: r.operation,
        changedKeys: r.field_keys,
        originInstallationId: r.origin_installation_id,
        cause: r.cause,
        relatedRecordIds: r.related_record_ids.filter(
          (id) =>
            visible.has(id) &&
            (!r.record_id || currentCalendarLinks.get(r.record_id)?.has(id) !== false),
        ),
        mergedIntoId: r.merged_into_id && visible.has(r.merged_into_id) ? r.merged_into_id : null,
      }));
    return changes;
  }
  /**
   * One page after `head.after`, rechecked against retention once read.
   * The recheck relies on READ COMMITTED (`inWorkspace`'s default): each
   * statement takes a fresh snapshot, so the recheck sees any prune whose
   * deletions the page read saw. Under a single snapshot (REPEATABLE READ)
   * the head and page would instead agree with each other, which is safe
   * too; only mixing snapshots between the page and the recheck is not.
   */
  async page(tx: Tx, schema: CompiledSchema, workspace: string, head: FeedHead, limit: number) {
    const { current, after } = head;
    // Order by the column, not the `position::text` alias, which sorts as text.
    const raw = await tx<
      ChangeRow[]
    >`select position::text,record_id,object_type_id,operation,field_keys,related_record_ids,origin_installation_id,cause,merged_into_id
    from record_changes where workspace_id=${workspace} and position>${after}::bigint and position<=${current}::bigint order by record_changes.position limit ${limit + 1}`;
    if (await overtaken(tx, workspace, after)) throw cursorExpired();
    const page = raw.slice(0, limit),
      changes = await this.present(tx, schema, workspace, page);
    return {
      changes,
      nextCursor: changeCursor(workspace, page.at(-1)?.position ?? after),
      headCursor: changeCursor(workspace, current),
      hasMore: raw.length > limit,
    };
  }
  async at(caller: Caller, position: string, catalog: RunReleases) {
    if (!/^[1-9][0-9]{0,18}$/.test(position) || BigInt(position) > 9223372036854775807n)
      throw new AppError(
        400,
        'invalid_change_position',
        'changePosition must be a positive bigint',
      );
    if (!caller.scopes.includes('read') && !caller.scopes.includes('admin'))
      throw new AppError(403, 'forbidden', 'read scope required');
    const run = caller.run;
    if (run) {
      const owned = await withRead(
        this.sql,
        caller,
        async (tx, schema) => {
          const [job] = await tx<
            {
              change_snapshot: ChangeRow | null;
              bindings: StoredBindingPlan | null;
            }[]
          >`select j.change_snapshot, i.bindings from extension_jobs j
            join extension_installations i on i.id = j.installation_id
            where j.id=${run.jobId} and j.trigger_kind='change' and j.input->>'changePosition'=${position}`;
          if (!job?.change_snapshot) return undefined;
          const [item] = await this.present(tx, schema, caller.workspaceId, [job.change_snapshot]);
          if (!item) throw notFound('record change');
          if (!job.bindings) return item;
          // A live run: resolve by its pinned digest whatever this process's
          // execution settings, and retry (503) only if the release isn't loaded.
          const { manifest } = catalog.forRun({
            registrationId: run.registrationId,
            releaseDigest: run.releaseDigest,
          });
          const trigger = manifest.functions.find(
            (fn) => fn.universalId === run.functionId,
          )?.trigger;
          const binding =
            trigger?.kind === 'change' ? job.bindings.destinations[trigger.binding] : undefined;
          const object = schema.objectsById.get(item.objectTypeId);
          if (!binding || !object || !binding.objects.includes(object.state.universalId))
            return { ...item, changedKeys: [] };
          const changed = new Set(item.changedKeys);
          const changedIds = new Set(
            object.activeFields
              .filter((field) => changed.has(field.key))
              .map((field) => field.universalId),
          );
          const changedKeys = Object.entries(binding.fields)
            .filter(([, field]) => field && changedIds.has(field.id))
            .map(([key]) => key)
            .sort();
          return { ...item, changedKeys };
        },
        { schema: true },
      );
      if (owned) return owned;
    }
    const page = await this.list(caller, {
      after: changeCursor(caller.workspaceId, (BigInt(position) - 1n).toString()),
      limit: 1,
    });
    const item = page.changes.find(
      (change) => change.cursor === changeCursor(caller.workspaceId, position),
    );
    if (!item) throw notFound('record change');
    return item;
  }
  async list(caller: Caller, input: { after?: string; limit?: number } = {}) {
    if (!caller.scopes.includes('read') && !caller.scopes.includes('admin'))
      throw new AppError(403, 'forbidden', 'read scope required');
    const limit = input.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
      throw new AppError(400, 'invalid_limit', 'limit must be 1–1000');
    return withRead(
      this.sql,
      caller,
      async (tx, schema) => {
        const head = await readHead(tx, caller.workspaceId, input.after);
        return this.page(tx, schema, caller.workspaceId, head, limit);
      },
      { schema: true },
    );
  }
}
