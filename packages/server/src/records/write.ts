import { gmailRegistrationId } from '@retainer/extension/gmail-provider';
import { type Actor, type ActorType, isProfileAlias } from '@retainer/shared';
import { stopJobsForRecords } from '../assignment-runtime/delivery.js';
import { projectCalendarEntry, refuseManagedEntry } from '../calendars/entry.js';
import {
  type CallerPerson,
  type InstallationBinding,
  type RunBinding,
  seesMemberEmails,
} from '../caller.js';
import type { RecordChanges } from '../changes/types.js';
import type { CliDecision } from '../db/cli.js';
import { isUuid } from '../db/ids.js';
import type { StaffBinding } from '../db/platform-admin.js';
import type { AssertionStatus, ReviewReason } from '../db/schema.js';
import { preciseTimestamp } from '../db/timestamps.js';
import { jsonValue, lockCalendarParticipants, type Tx } from '../db/tx.js';
import { AppError, notFound, profileNotSupported } from '../errors.js';
import { readOnlyFieldsFor, refuseOwnedWrite } from '../extension-runtime/owned-fields.js';
import { attachFileReferences, validateFileReferences } from '../files/references.js';
import { lockLinkedInThreadsOf, retractLinkedInThreadsOf } from '../memory/linkedin-threads.js';
import type { CompiledObject, CompiledSchema } from '../schema/compiled.js';
import { type FieldState, relationTargetIds } from '../schema/types.js';
import { identifiersFor, searchTextOf } from './derive.js';
import { resolveMemberValues } from './members.js';
import { MAX_MERGE_HOPS, matchEmails } from './participant-matches.js';
import { searchVector } from './search-sql.js';
import { pruneHiddenViewGroups } from './view-groups.js';
import {
  compareAssertions,
  hasPrecedence,
  pickWinner,
  type RankedAssertion,
  reviewReason,
} from './winner.js';

/** Everything a write needs: who, where, and the schema it validated against. */
export type WriteContext = {
  workspaceId: string;
  actor: Actor;
  cli?: CliDecision;
  run?: RunBinding;
  installation?: InstallationBinding;
  staff?: StaffBinding;
  /** Server-only managed-import context; never read from an ordinary record payload. */
  sourceItemId?: string;
  managedTaskRemovalIds?: readonly string[];
  changes?: RecordChanges;
  /** Looks at a record whose fields were just written, and throws to undo the write. */
  written?: (
    record: { id: string; object: CompiledObject },
    fields: readonly FieldState[],
  ) => Promise<void> | undefined;
  schema: CompiledSchema;
  /** Agent assertions below this confidence wait for review (rule 2.3). */
  confidenceThreshold: number;
  /**
   * The person whose personal memory the credential reaches (personal memory
   * spec 4.3); `app.user_id` is set to them for the transaction.
   */
  person?: CallerPerson | undefined;
};

export type WriteOptions = {
  /** Reserved for the calendar copy projector. */
  calendarProjection?: boolean;
  /** Reserved for the managed source correction service. */
  sourceCorrection?: boolean;
  /** The event record the values come from; kept as provenance. */
  sourceRecordId?: string | null;
  /**
   * When the claim was true at the source: the cited event's `occurred_at`.
   * Without it, the server's clock at write time (rule 2.2).
   */
  observedAt?: Date | null;
  /** `log_event` writing an event's own initial values (6.2). */
  isInitial?: boolean;
  /** 0..1; direct writes are 1. */
  confidence?: number;
  /** Rejects the write if the record changed since (rule 2.5). */
  expectedUpdatedAt?: string;
  /** Members a merge may keep though they left: those either record held before it, by field key. */
  heldMembers?: readonly Record<string, unknown>[];
};

/** What happened to each written field (6.2). */
export type FieldWriteStatus = 'applied' | 'pending_review' | 'superseded';

export type LockedRecord = {
  id: string;
  object_type_id: string;
  data: Record<string, unknown>;
  deleted_at: Date | null;
  merged_into_id: string | null;
};

/** Another record already holds a unique value (1.2). */
export class UniqueConflictError extends AppError {
  constructor(
    readonly field: FieldState,
    readonly value: string,
    readonly recordId: string,
  ) {
    super(
      409,
      'unique_conflict',
      `${field.name} value ${value} already belongs to record ${recordId}`,
      {
        field: field.name,
        value,
        recordId,
        candidates: [recordId],
        errors: [{ field: field.name, message: 'already belongs to another record' }],
      },
    );
  }
}

type AssertionRow = {
  id: string;
  field_id: string;
  value: unknown;
  actor: Actor;
  status: AssertionStatus;
  observed_at: Date;
  created_at: Date;
};

const toRanked = (row: AssertionRow): RankedAssertion => ({
  id: row.id,
  actorType: row.actor.type,
  observedAt: row.observed_at,
  createdAt: row.created_at,
  status: row.status,
  value: row.value,
});

/** Fields whose values become rows in `record_identifiers`. */
const hasIdentifiers = (field: FieldState) =>
  field.isUnique || field.type === 'emails' || field.type === 'phones' || field.type === 'links';

/** Follows `merged_into_id` to the surviving record (4.2). */
export async function resolveRecordId(tx: Tx, workspaceId: string, id: string): Promise<string> {
  if (isProfileAlias(id)) throw profileNotSupported(id);
  if (!isUuid(id)) throw notFound('record', { id });
  let current = id;
  for (let hops = 0; hops < MAX_MERGE_HOPS; hops++) {
    const [row] = await tx<{ merged_into_id: string | null }[]>`
      select merged_into_id from records where id = ${current} and workspace_id = ${workspaceId}`;
    if (!row) throw notFound('record', { id });
    if (!row.merged_into_id) return current;
    current = row.merged_into_id;
  }
  throw new AppError(409, 'merge_cycle', `record ${id} has a merge chain that does not end`);
}

/**
 * Locks a live record for writing (rule 2.5). A merged ID resolves to the
 * surviving record; a deleted record cannot be written.
 *
 * Writes take `FOR NO KEY UPDATE`, so they serialize with each other but
 * not with the `FOR KEY SHARE` a relation write takes on its target. Merges
 * and deletes take `FOR UPDATE`, which waits for both.
 */
export async function lockRecord(tx: Tx, workspaceId: string, id: string): Promise<LockedRecord> {
  const canonical = await resolveRecordId(tx, workspaceId, id);
  const [row] = await tx<LockedRecord[]>`
    select id, object_type_id, data, deleted_at, merged_into_id from records
    where id = ${canonical} and workspace_id = ${workspaceId}
    for no key update`;
  if (!row) throw notFound('record', { id });
  if (row.merged_into_id) return lockRecord(tx, workspaceId, row.merged_into_id);
  if (row.deleted_at) {
    throw new AppError(409, 'record_deleted', `record ${canonical} is deleted`, {
      recordId: canonical,
    });
  }
  return row;
}

/**
 * The object of a record a caller writes. A profile (personal memory spec
 * 4.4) is refused with the tools that take it.
 */
export function objectOf(
  schema: CompiledSchema,
  record: { id?: string; object_type_id: string },
): CompiledObject {
  const object = schema.objectsById.get(record.object_type_id);
  if (object?.profile) throw profileNotSupported(record.id);
  if (object?.hidden) throw notFound('record', record.id ? { id: record.id } : undefined);
  if (object?.state.status !== 'active') {
    throw new AppError(409, 'object_deleted', 'the object of this record was deleted');
  }
  return object;
}

type TargetRow = {
  id: string;
  object_type_id: string;
  deleted_at: Date | null;
  merged_into_id: string | null;
};

/**
 * Locks relation targets `FOR KEY SHARE` in sorted ID order, following
 * merges (4.2). A merge locks the record it removes `FOR UPDATE`, so this
 * waits for it; READ COMMITTED then sees the merged row, and the value
 * moves to the survivor.
 */
export async function lockTargets(
  tx: Tx,
  workspaceId: string,
  ids: readonly string[],
): Promise<Map<string, TargetRow | undefined>> {
  const lock = (some: readonly string[]) => tx<TargetRow[]>`
    select id, object_type_id, deleted_at, merged_into_id from records
    where workspace_id = ${workspaceId} and id = any(${some as string[]}::uuid[])
    order by id for key share`;
  const rows = new Map((await lock(ids)).map((r) => [r.id, r]));
  const targets = new Map<string, TargetRow | undefined>();
  for (const id of ids) {
    let row = rows.get(id);
    for (let hops = 0; row?.merged_into_id && hops < MAX_MERGE_HOPS; hops++) {
      [row] = await lock([row.merged_into_id]);
    }
    targets.set(id, row?.merged_into_id ? undefined : row);
  }
  return targets;
}

/** The objects a relation field may point at, by their compiled schema entries. */
export function relationTargets(schema: CompiledSchema, field: FieldState): CompiledObject[] {
  return relationTargetIds(field.settings).flatMap((id) => {
    const target = schema.objectsByUniversalId.get(id);
    return target ? [target] : [];
  });
}

/**
 * Relation values must point at a live record of the target object, in this
 * workspace. A merged ID is replaced by its surviving record, as for any ID
 * a caller passes.
 */
async function checkRelationTargets(
  tx: Tx,
  context: WriteContext,
  object: CompiledObject,
  writes: Map<FieldState, unknown>,
): Promise<void> {
  const relations = [...writes].filter(
    (entry): entry is [FieldState, string | string[]] =>
      entry[0].type === 'relation' && entry[1] !== null,
  );
  if (relations.length === 0) return;
  const byId = await lockTargets(tx, context.workspaceId, [
    ...new Set(relations.flatMap(([, value]) => (Array.isArray(value) ? value : [value]))),
  ]);
  const errors = [];
  for (const [field, value] of relations) {
    const allowed = relationTargets(context.schema, field);
    const resolved: string[] = [];
    for (const targetId of Array.isArray(value) ? value : [value]) {
      const target = byId.get(targetId);
      if (!target || target.deleted_at) {
        errors.push({ field: field.name, message: `no live record ${targetId}` });
      } else if (!allowed.some((o) => o.id === target.object_type_id)) {
        errors.push({
          field: field.name,
          message: `record ${targetId} is not a ${allowed.map((o) => o.name).join(' or ') || 'valid target'}`,
        });
      } else resolved.push(target.id);
    }
    // A merged ID is replaced by its survivor; a set is normalized again,
    // since two IDs may now name one record.
    writes.set(
      field,
      Array.isArray(value) ? [...new Set(resolved)].sort() : (resolved[0] ?? value),
    );
  }
  if (errors.length > 0) {
    throw new AppError(422, 'invalid_values', `invalid values for ${object.name}`, { errors });
  }
}

/**
 * The write path (rules 2.2–2.5). With the record row locked: insert one
 * assertion per field, recompute only the touched fields' winners, then
 * update `data`, `record_links`, `record_identifiers`, label and search in
 * the same transaction.
 */
export async function writeFields(
  tx: Tx,
  context: WriteContext,
  object: CompiledObject,
  record: LockedRecord,
  writes: Map<FieldState, unknown>,
  options: WriteOptions = {},
): Promise<Record<string, FieldWriteStatus>> {
  if (object.state.class === 'calendar' && !options.calendarProjection) {
    await refuseManagedEntry(tx, record.id);
    if ([...writes.keys()].some((field) => field.name === 'source')) {
      throw new AppError(422, 'invalid_values', 'source is set by the calendar provider');
    }
  }
  const [managed] = await tx`select 1 from source_revisions where event_id=${record.id}`;
  if (
    managed &&
    !(
      options.sourceCorrection &&
      context.actor.type === 'user' &&
      [...writes.keys()].every(
        (field) => field === object.core?.title || field === object.core?.summary,
      )
    )
  )
    throw new AppError(
      409,
      'immutable_source_revision',
      'Synced events are read-only here. A workspace admin can use Correct synced event in the web app, ' +
        'correct_synced_event in MCP, or retainer event correct in the CLI. ' +
        'For other changes, edit the original in the source app if supported and let the integration sync it.',
    );
  if (options.expectedUpdatedAt !== undefined) {
    // Compared by the database, at its microsecond precision: a JavaScript
    // Date would let two changes in one millisecond share a precondition.
    const [current] = await tx<{ same: boolean; updated_at: string }[]>`
      select updated_at = ${options.expectedUpdatedAt}::timestamptz as same,
        ${tx.unsafe(preciseTimestamp('updated_at'))} as updated_at
      from records where id = ${record.id}`;
    if (!current?.same)
      throw new AppError(412, 'stale_write', 'the record changed since expectedUpdatedAt', {
        updatedAt: current?.updated_at,
      });
  }
  const fields = [...writes.keys()];
  const fieldIds = fields.map((f) => f.id as string);
  refuseOwnedWrite(await readOnlyFieldsFor(tx, context, fieldIds), fields);
  await validateFileReferences(tx, context, record.id, writes);
  await checkRelationTargets(tx, context, object, writes);
  await resolveMemberValues(tx, object, record.data, writes, {
    ...(options.heldMembers ? { alsoHeld: options.heldMembers } : {}),
    // An extension credential gets members' IDs and names only (member-field spec §11).
    emails: seesMemberEmails(context),
  });

  const [clock] = await tx<{ now: Date }[]>`select clock_timestamp() as now`;
  const observedAt = options.observedAt ?? (clock?.now as Date);
  const confidence = options.confidence ?? 1;
  const actorType: ActorType = context.actor.type;

  const existing = await tx<AssertionRow[]>`
    select id, field_id, value, actor, status, observed_at, created_at from field_assertions
    where record_id = ${record.id} and field_id = any(${fieldIds}::uuid[])
      and status in ('active', 'superseded')`;

  const statuses: Record<string, FieldWriteStatus> = {};
  const winners = new Map<FieldState, AssertionRow | undefined>();

  for (const field of fields) {
    const value = writes.get(field);
    const current = existing.filter((a) => a.field_id === field.id);
    const precedence = hasPrecedence(field);
    const currentWinner = pickWinner(current.map(toRanked), precedence);
    const reason: ReviewReason | null = precedence
      ? reviewReason(
          { actorType, value, observedAt, confidence },
          currentWinner,
          context.confidenceThreshold,
        )
      : null;

    const [inserted] = await tx<AssertionRow[]>`
      insert into field_assertions (workspace_id, record_id, field_id, value, actor,
        source_record_id, is_initial, confidence, status, review_reason, observed_at, created_at, write_at)
      values (${context.workspaceId}, ${record.id}, ${field.id as string},
        ${value === null ? null : tx.json(jsonValue(value))}, ${tx.json(context.actor)},
        ${options.sourceRecordId ?? null}, ${options.isInitial ?? false}, ${confidence},
        ${reason ? 'pending_review' : 'active'}, ${reason}, ${observedAt}, clock_timestamp(), transaction_timestamp())
      returning id, field_id, value, actor, status, observed_at, created_at`;
    const assertion = inserted as AssertionRow;
    await attachFileReferences(tx, context.workspaceId, assertion.id, field, value);

    if (reason) {
      statuses[field.name] = 'pending_review';
      continue;
    }

    const candidates = [...current, assertion];
    const winner = candidates.find(
      (a) => a.id === pickWinner(candidates.map(toRanked), precedence)?.id,
    );
    const winnerId = winner?.id as string;
    await tx`update field_assertions set status = 'active'
      where id = ${winnerId} and status <> 'active'`;
    await tx`update field_assertions set status = 'superseded'
      where record_id = ${record.id} and field_id = ${field.id as string}
        and status = 'active' and id <> ${winnerId}`;
    statuses[field.name] = winnerId === assertion.id ? 'applied' : 'superseded';
    winners.set(field, winner);
  }

  if (winners.size > 0) await applyWinners(tx, context, object, record, winners);
  await context.written?.(
    { id: record.id, object },
    fields.filter((field) => statuses[field.name] === 'applied'),
  );
  return statuses;
}

/**
 * Makes `records.data`, `record_links`, `record_identifiers`, the label and
 * the search text follow the given fields' winners (rule 2.4). The record
 * must be locked.
 */
async function applyWinners(
  tx: Tx,
  context: WriteContext,
  object: CompiledObject,
  record: LockedRecord,
  winners: Map<FieldState, AssertionRow | undefined>,
  identifiersDone: ReadonlySet<FieldState> = new Set(),
): Promise<void> {
  await context.changes?.capture(tx, record.id);
  const data = { ...record.data };
  for (const [field, winner] of winners) {
    if (field.type === 'relation') {
      // One edge per target; a set's edges are marked by the database (5.3).
      const targets = Array.isArray(winner?.value)
        ? (winner.value as string[])
        : winner?.value
          ? [winner.value as string]
          : [];
      // Only the edges that changed: a set gaining one member keeps the rest.
      await tx`delete from record_links where source_record_id = ${record.id}
        and field_id = ${field.id as string} and target_record_id <> all(${targets}::uuid[])`;
      if (targets.length > 0) {
        await tx`
          insert into record_links ${tx(
            targets.map((target) => ({
              workspace_id: context.workspaceId,
              field_id: field.id as string,
              source_record_id: record.id,
              target_record_id: target,
              created_by: tx.json(jsonValue(winner?.actor ?? context.actor)),
            })),
          )}
          on conflict (workspace_id, source_record_id, field_id, target_record_id) do update
            set created_by = excluded.created_by
            where record_links.created_by is distinct from excluded.created_by`;
      }
      continue;
    }
    if (winner) data[field.key] = winner.value;
    else delete data[field.key];

    if (hasIdentifiers(field) && !identifiersDone.has(field)) {
      await replaceIdentifiers(tx, context, record.id, field, winner?.value ?? null);
    }
  }

  if (object.state.class === 'calendar')
    await projectCalendarEntry(tx, context.workspaceId, record.id, data);
  const { label, body } = searchTextOf(object.state.fields, object.labelField, data);
  await tx`
    update records set data = ${tx.json(jsonValue(data))}, label = ${label},
      search = ${searchVector(tx, label, body)}, updated_at = clock_timestamp(),
      updated_by = ${tx.json(context.actor)}
    where id = ${record.id}`;
  record.data = data;
}

/**
 * Recomputes fields of a locked record from their eligible assertions alone
 * (rule 2.4): the winner becomes `active`, the rest `superseded`, and the
 * derived data follows. Used after assertions stop counting, e.g. when their
 * source is retracted.
 *
 * An older value can no longer be restored when another record has since
 * claimed it (1.2). Rather than fail, so that a retraction always takes
 * effect, that candidate waits for review (`unique_conflict`) and the next
 * one wins; accepting it later fails until the claim is released. With
 * `onUniqueConflict: 'refuse'`, the claim fails the write instead
 * (`UniqueConflictError`), for callers that must not lose a value that way.
 */
export async function recomputeFields(
  tx: Tx,
  context: WriteContext,
  object: CompiledObject,
  record: LockedRecord,
  fieldIds: readonly string[],
  { onUniqueConflict = 'review' }: { onUniqueConflict?: 'review' | 'refuse' } = {},
): Promise<void> {
  const fields = fieldIds
    .map((id) => object.fieldsById.get(id))
    .filter((f): f is FieldState => f !== undefined);
  if (fields.length === 0) return;
  const rows = await tx<AssertionRow[]>`
    select id, field_id, value, actor, status, observed_at, created_at from field_assertions
    where record_id = ${record.id} and field_id = any(${fields.map((f) => f.id as string)}::uuid[])
      and status in ('active', 'superseded')`;
  const winners = new Map<FieldState, AssertionRow | undefined>();
  const claimed = new Set<FieldState>();
  for (const field of fields) {
    const ranked = rows
      .filter((r) => r.field_id === field.id)
      .sort((a, b) => compareAssertions(toRanked(a), toRanked(b), hasPrecedence(field)));
    let winner: AssertionRow | undefined = ranked[0];
    if (field.isUnique) {
      // The claim attempt itself is the test, so a claim another transaction
      // has made but not yet committed is waited for, not missed.
      winner = undefined;
      for (const candidate of ranked) {
        try {
          // A rejected multi-value candidate may have written some claims.
          // Roll them back before computing which claims the winner adds.
          await tx.savepoint(async (sp) => {
            const holder = await claimIdentifiers(
              sp as unknown as Tx,
              context,
              record.id,
              field,
              candidate.value,
            );
            if (holder) throw new UniqueConflictError(field, holder.value, holder.recordId);
          });
          winner = candidate;
          break;
        } catch (error) {
          if (!(error instanceof UniqueConflictError) || onUniqueConflict === 'refuse') throw error;
        }
        await tx`update field_assertions set status = 'pending_review',
            review_reason = 'unique_conflict'
          where id = ${candidate.id}`;
      }
      if (!winner) await claimIdentifiers(tx, context, record.id, field, null);
      claimed.add(field);
    }
    const winnerId = winner?.id;
    if (winnerId) {
      await tx`update field_assertions set status = 'active'
        where id = ${winnerId} and status <> 'active'`;
    }
    await tx`update field_assertions set status = 'superseded'
      where record_id = ${record.id} and field_id = ${field.id as string}
        and status = 'active' and id is distinct from ${winnerId ?? null}::uuid`;
    winners.set(field, winner);
  }
  await applyWinners(tx, context, object, record, winners, claimed);
}

/** Locks records `FOR UPDATE` in sorted ID order (rule 2.5), for merges and retraction. */
export async function lockRecordsForUpdate(
  tx: Tx,
  workspaceId: string,
  ids: readonly string[],
): Promise<LockedRecord[]> {
  if (ids.length === 0) return [];
  return tx<LockedRecord[]>`
    select id, object_type_id, data, deleted_at, merged_into_id from records
    where workspace_id = ${workspaceId} and id = any(${[...ids].sort()}::uuid[])
    order by id for update`;
}

/** An assertion that stopped counting, with the status it had. */
export type RemovedClaim = { record_id: string; field_id: string; status: string };

/**
 * After assertions stop counting (retracted or deleted), recomputes the
 * fields where one of them was winning, on the given locked records. Every
 * identifier those winners held is released first, across all records, so
 * a claim from one record cannot block another's previous value from
 * coming back. Returns the IDs of the records recomputed.
 */
export async function releaseAndRecompute(
  tx: Tx,
  context: WriteContext,
  locked: readonly LockedRecord[],
  removed: readonly RemovedClaim[],
): Promise<string[]> {
  const winners = removed.filter((c) => c.status === 'active');
  if (winners.length > 0) {
    await tx`
      delete from record_identifiers ri
      using unnest(${winners.map((c) => c.record_id)}::uuid[],
        ${winners.map((c) => c.field_id)}::uuid[]) as r(record_id, field_id)
      where ri.workspace_id = ${context.workspaceId}
        and ri.record_id = r.record_id and ri.field_id = r.field_id`;
  }
  const recomputed: string[] = [];
  for (const record of locked) {
    const fieldIds = [
      ...new Set(winners.filter((c) => c.record_id === record.id).map((c) => c.field_id)),
    ];
    const object = context.schema.objectsById.get(record.object_type_id);
    if (fieldIds.length === 0 || !object) continue;
    await recomputeFields(tx, context, object, record, fieldIds);
    recomputed.push(record.id);
  }
  return recomputed;
}

/**
 * Closes pending merge suggestions that involve records which are no
 * longer live (merged or deleted), so review only ever lists live pairs.
 */
export async function closeSuggestionsFor(
  tx: Tx,
  context: WriteContext,
  recordIds: readonly string[],
): Promise<void> {
  if (recordIds.length === 0) return;
  await tx`
    update merge_suggestions set status = 'dismissed', decided_by = ${tx.json(context.actor)},
      decided_at = clock_timestamp()
    where workspace_id = ${context.workspaceId} and status = 'pending'
      and (record_a_id = any(${recordIds as string[]}::uuid[])
        or record_b_id = any(${recordIds as string[]}::uuid[]))`;
}

/**
 * Replaces a field's identifier rows with those of its new winning value.
 * A claim another record already holds fails the whole write with the
 * holder's ID; ON CONFLICT waits for a concurrent claimer to commit or roll
 * back first, so the loser of a race sees the winner.
 */
async function replaceIdentifiers(
  tx: Tx,
  context: WriteContext,
  recordId: string,
  field: FieldState,
  value: unknown,
): Promise<void> {
  const conflict = await claimIdentifiers(tx, context, recordId, field, value);
  if (conflict) throw new UniqueConflictError(field, conflict.value, conflict.recordId);
}

/**
 * Replaces a field's identifier rows, returning the first claim another
 * record holds. The caller rolls back a partial attempt before retrying.
 */
async function claimIdentifiers(
  tx: Tx,
  { workspaceId, schema, changes }: WriteContext,
  recordId: string,
  field: FieldState,
  value: unknown,
): Promise<{ value: string; recordId: string } | null> {
  const fieldId = field.id as string;
  const identifiers = identifiersFor(field, value);
  const emails = [
    ...new Set(identifiers.filter((entry) => entry.kind === 'email').map((entry) => entry.value)),
  ];
  const prior = emails.length
    ? await tx<{ value: string }[]>`select distinct value from record_identifiers
        where record_id=${recordId} and field_id=${fieldId} and kind='email' and value=any(${emails}::text[])`
    : [];
  const known = new Set(prior.map((entry) => entry.value));
  const added = emails.filter((email) => !known.has(email));
  if (field.isUnique && added.length) await lockCalendarParticipants(tx, workspaceId);
  await tx`delete from record_identifiers where record_id = ${recordId} and field_id = ${fieldId}`;
  for (const identifier of identifiers) {
    if (!field.isUnique) {
      await tx`
        insert into record_identifiers (workspace_id, record_id, field_id, kind, value, is_claim)
        values (${workspaceId}, ${recordId}, ${fieldId}, ${identifier.kind}, ${identifier.value},
          false)`;
      continue;
    }
    const claimed = await tx`
      insert into record_identifiers (workspace_id, record_id, field_id, kind, value, is_claim)
      values (${workspaceId}, ${recordId}, ${fieldId}, ${identifier.kind}, ${identifier.value}, true)
      on conflict (workspace_id, field_id, value) where is_claim do nothing
      returning id`;
    if (claimed.length === 0) {
      const [holder] = await tx<{ record_id: string }[]>`
        select record_id from record_identifiers
        where workspace_id = ${workspaceId} and field_id = ${fieldId}
          and value = ${identifier.value} and is_claim`;
      return { value: identifier.value, recordId: holder?.record_id ?? 'unknown' };
    }
  }
  if (field.isUnique && added.length) {
    const matches = await matchEmails(tx, workspaceId, schema, added, true);
    const resolved = added.filter((email) => {
      const ids = matches.get(email)?.live;
      return ids?.length === 1 && ids[0] === recordId;
    });
    if (resolved.length) {
      const links = await tx<{ id: string; event_id: string }[]>`
        select l.id,l.event_id from event_links l
        join calendar_meetings m on m.workspace_id=l.workspace_id and m.record_id=l.event_id
        join records entry on entry.workspace_id=m.workspace_id and entry.id=m.record_id
        where l.workspace_id=${workspaceId} and entry.deleted_at is null
          and not m.private and not m.suppressed
          and l.link='participant' and l.record_id is null and l.unmatched_reason='no_match'
          and l.handle=any(${resolved}::text[])`;
      if (links.length) {
        if (changes) {
          for (const id of new Set(links.map((link) => link.event_id))) {
            await changes.capture(tx, id);
          }
        }
        await tx`update event_links set record_id=${recordId},unmatched_reason=null
          where id=any(${links.map((link) => link.id)}::uuid[]) and record_id is null`;
      }
    }
  }
  if (added.length) {
    await tx`insert into gmail_contact_additions(workspace_id,record_id,email,history_days)
      select r.workspace_id,r.id,e.email,(i.settings->>'historyDays')::numeric::int
      from records r
      join object_types o on o.id=r.object_type_id and o.workspace_id=r.workspace_id
      join extension_installations i on i.workspace_id=r.workspace_id and i.registration_id=${gmailRegistrationId}
      cross join unnest(${added}::text[]) as e(email)
      where r.id=${recordId} and r.workspace_id=${workspaceId} and r.private_to_user is null
        and r.deleted_at is null and r.merged_into_id is null
        and i.state='active'
        and i.bindings #>> '{destinations,person,objects,0}' = o.universal_id::text
        and i.bindings #>> '{destinations,person,fields,emails,id}' = ${field.universalId}
        and (i.settings->>'historyDays') ~ '^[0-9]{1,4}$'
        and (i.settings->>'historyDays')::numeric between 0 and 3650`;
  }
  return null;
}

/** Inserts an empty record row; the caller writes its values with `writeFields`. */
export async function insertRecord(
  tx: Tx,
  context: WriteContext,
  object: CompiledObject,
  id?: string,
): Promise<LockedRecord> {
  const [row] = await tx<LockedRecord[]>`
    insert into records (id, workspace_id, object_type_id, created_by, updated_by)
    values (coalesce(${id ?? null}::uuid, uuidv7()), ${context.workspaceId}, ${object.id}, ${tx.json(context.actor)},
      ${tx.json(context.actor)})
    returning id, object_type_id, data, deleted_at, merged_into_id`;
  if (row) context.changes?.created(row.id);
  return row as LockedRecord;
}

/**
 * Recomputes a record's values from its assertions alone (rule 2.4). Used
 * to prove `records.data` is a cache, and to rebuild it.
 */
export async function computeDataFromAssertions(
  tx: Tx,
  object: CompiledObject,
  recordId: string,
): Promise<Record<string, unknown>> {
  const rows = await tx<AssertionRow[]>`
    select id, field_id, value, actor, status, observed_at, created_at from field_assertions
    where record_id = ${recordId} and status in ('active', 'superseded')`;
  const data: Record<string, unknown> = {};
  for (const field of object.state.fields) {
    if (field.type === 'relation') continue;
    const winner = pickWinner(
      rows.filter((r) => r.field_id === field.id).map(toRanked),
      hasPrecedence(field),
    );
    if (winner) data[field.key] = winner.value;
  }
  return data;
}

/**
 * The record and every live record that deleting it reaches through
 * `onDelete: cascade` relations, at any depth: what `softDeleteRecord`
 * deletes, and what the delete dialog warns about beforehand.
 */
export async function cascadeSet(
  tx: Tx,
  schema: CompiledSchema,
  roots: readonly string[],
): Promise<Set<string>> {
  const cascadeFieldIds = schema.state.objects.flatMap((o) =>
    o.fields
      .filter((f) => f.status === 'active' && f.settings.onDelete === 'cascade')
      .map((f) => f.id as string),
  );
  const ids = new Set(roots);
  let frontier = [...ids];
  while (frontier.length > 0 && cascadeFieldIds.length > 0) {
    const rows = await tx<{ id: string }[]>`
      select distinct l.source_record_id as id from record_links l
      join records r on r.id = l.source_record_id and r.deleted_at is null
      where l.target_record_id = any(${frontier}::uuid[])
        and l.field_id = any(${cascadeFieldIds}::uuid[])`;
    frontier = rows.map((r) => r.id).filter((rid) => !ids.has(rid));
    for (const rid of frontier) ids.add(rid);
  }
  return ids;
}

/** Every record deleting `roots` deletes, sorted; delete previews count the same set. */
export async function deletionPlan(
  tx: Tx,
  workspace: string,
  schema: CompiledSchema,
  roots: string | readonly string[],
) {
  // Deleting an event deletes its whole thread, including a thread a cascade
  // reaches through another record, so expand threads and cascades until stable.
  // Each pass walks only the records the last one added.
  const ids = new Set<string>();
  let frontier = typeof roots === 'string' ? [roots] : [...new Set(roots)];
  while (frontier.length > 0) {
    for (const id of frontier) ids.add(id);
    const threadEvents = await tx<{ id: string }[]>`
      select m.event_id as id from event_bodies m join records r on r.id=m.event_id
      where m.workspace_id=${workspace} and r.deleted_at is null
        and m.thread_id in (select thread_id from event_bodies
          where workspace_id=${workspace} and event_id=any(${frontier}::uuid[]) and thread_id is not null)`;
    const roots = [...frontier, ...threadEvents.map(({ id }) => id).filter((id) => !ids.has(id))];
    for (const id of roots) ids.add(id);
    frontier = [...(await cascadeSet(tx, schema, roots))].filter((id) => !ids.has(id));
  }
  return [...ids].sort();
}

export async function requireReviewedRecord(tx: Tx, id: string, expectedUpdatedAt: string) {
  const [row] = await tx<{ unchanged: boolean }[]>`
    select updated_at=${expectedUpdatedAt}::timestamptz as unchanged from records
    where id=${id} and deleted_at is null and merged_into_id is null`;
  if (!row?.unchanged)
    throw new AppError(
      409,
      'record_changed',
      'The record changed. Refresh the preview and review it again.',
    );
}

/** Plans what deleting the roots deletes, and locks all of it in sorted ID order (rule 2.5). */
export async function lockDeletion(
  tx: Tx,
  context: WriteContext,
  roots: string | readonly string[],
) {
  let sorted = await deletionPlan(tx, context.workspaceId, context.schema, roots);
  // An import holding a LinkedIn thread lock may be adding a delta: wait for it
  // and plan again, so the deletion covers every delta of the thread.
  if (await lockLinkedInThreadsOf(tx, context.workspaceId, sorted))
    sorted = await deletionPlan(tx, context.workspaceId, context.schema, roots);
  return { sorted, locked: await lockRecordsForUpdate(tx, context.workspaceId, sorted) };
}

/** Deletes exactly the records `lockDeletion` locked, unless one of them may not be deleted. */
export async function deleteLocked(
  tx: Tx,
  context: WriteContext,
  { sorted, locked }: Awaited<ReturnType<typeof lockDeletion>>,
): Promise<string[]> {
  await refuseOwnedRecordChange(
    tx,
    context,
    locked.filter((r) => !r.deleted_at),
    'delete',
  );
  if (context.managedTaskRemovalIds) {
    const [edited] = await tx`select 1 from source_tasks t where t.record_id=any(${sorted}::uuid[])
      and (t.state='detached' or exists(select 1 from field_assertions a where a.record_id=t.record_id and a.actor->>'type'='user')) limit 1`;
    if (edited)
      throw new AppError(
        409,
        'source_task_delete_conflict',
        'a cascade would remove a task a person edited; change the relationship before syncing removal',
      );
  }
  return markDeleted(tx, context, sorted);
}

/**
 * Soft-deletes a record (2.1). Relations to it with `onDelete: cascade`
 * soft-delete their source records too; `set_null` relations simply stop
 * resolving, since reads skip deleted targets. All affected records are
 * locked in sorted ID order (rule 2.5). Uniqueness claims stay, so writes
 * cannot silently recreate the record. Returns the IDs deleted; the events
 * among them are retracted by the caller (`deleteRecords`).
 */
export async function softDeleteRecord(
  tx: Tx,
  context: WriteContext,
  id: string,
): Promise<string[]> {
  const rootId = await resolveRecordId(tx, context.workspaceId, id);
  const { sorted, locked } = await lockDeletion(tx, context, rootId);
  const root = locked.find((r) => r.id === rootId);
  if (root) objectOf(context.schema, root);
  if (root?.deleted_at) {
    throw new AppError(409, 'record_deleted', `record ${rootId} is already deleted`, {
      recordId: rootId,
    });
  }
  return deleteLocked(tx, context, { sorted, locked });
}

/**
 * Refuses to merge or delete a record whose unique field is installation-owned
 * unless the caller is that installation (extensions spec 8). Merging needs a
 * person, so in practice nobody merges such a record. A merge could
 * make two of the app's records resolve to one, and a person's delete would
 * strand the app's record.
 */
export async function refuseOwnedRecordChange(
  tx: Tx,
  context: WriteContext,
  records: readonly Pick<LockedRecord, 'object_type_id'>[],
  action: 'merge' | 'delete',
) {
  const readOnly = await readOnlyFieldsFor(tx, context);
  if (readOnly.size === 0) return;
  for (const record of records) {
    const object = context.schema.objectsById.get(record.object_type_id);
    const key = object?.activeFields.find((f) => f.isUnique && f.id && readOnly.has(f.id));
    if (object && key)
      throw new AppError(
        403,
        'installation_owned',
        action === 'merge'
          ? `this ${object.name} belongs to the app that added it, so it cannot be merged`
          : `this ${object.name} belongs to the app that added it; only that app can delete it`,
        { field: key.name },
      );
  }
}

/** Sets `deleted_at` on locked records, returning those it deleted now. */
export async function markDeleted(
  tx: Tx,
  context: WriteContext,
  ids: readonly string[],
  options: { suppressCalendar?: boolean } = {},
): Promise<string[]> {
  if (ids.length === 0) return [];
  for (const id of ids) await context.changes?.capture(tx, id);
  const deleted = await tx<{ id: string }[]>`
    update records set deleted_at = clock_timestamp(), updated_at = clock_timestamp(),
      updated_by = ${tx.json(context.actor)}
    where id = any(${[...ids]}::uuid[]) and deleted_at is null
    returning id`;
  const sorted = deleted.map((r) => r.id).sort();
  if (sorted.length && options.suppressCalendar !== false)
    await tx`update calendar_meetings set suppressed=true where record_id=any(${sorted}::uuid[])`;
  await stopJobsForRecords(tx, context.workspaceId, sorted);
  await pruneHiddenViewGroups(tx, context.workspaceId, sorted, context.actor);
  if (sorted.length)
    // A retracted item is never imported again, so it stops waiting for people.
    await tx`with retracted as (
      update source_items set state='retracted',updated_at=clock_timestamp()
      where id in(select item_id from source_revisions where event_id=any(${sorted}::uuid[]) and is_current)
      returning id)
    delete from source_awaited_people where item_id in(select id from retracted)`;
  await retractLinkedInThreadsOf(tx, context.workspaceId, sorted);
  await tx`update source_tasks set state='local_deleted',content_digest=null where record_id=any(${sorted}::uuid[]) and state='synced' and record_id<>all(${[...(context.managedTaskRemovalIds ?? [])]}::uuid[])`;
  await closeSuggestionsFor(tx, context, sorted);
  return sorted;
}
