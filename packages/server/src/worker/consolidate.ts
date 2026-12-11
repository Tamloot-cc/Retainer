import type { LinksValue } from '@retainer/shared';
import type { Fragment } from 'postgres';
import type { Sql } from '../db/client.js';
import { inWorkspace, type Tx, tryLockConsolidator } from '../db/tx.js';
import { supportedFact } from '../memory/events.js';
import { duplicateUrlKey } from '../records/derive.js';

/**
 * The consolidator (4.2), run per workspace on a schedule. It never calls a
 * model and never changes what a claim says:
 *
 * - Exact duplicate facts (same record, same normalized text, same validity
 *   interval) are superseded by the oldest of them, which gains every
 *   duplicate's source links. The duplicates are kept. Near-duplicates and
 *   contradictions are left alone.
 * - Duplicate records are suggested, never merged: two live records of one
 *   object that share an email, phone or full URL identity, or whose labels
 *   are trigram-similar and that point at no different records through the
 *   same single relation (two patients' "X-rays" tasks are not one task).
 *   A person decides (`POST /v1/records/:id/merge` or dismiss). A decided
 *   pair is never suggested again. Events are never suggested: each is
 *   something that happened, logged from its own source.
 */

/** Labels at least this trigram-similar suggest a duplicate (pg_trgm `similarity`). */
export const NAME_SIMILARITY = 0.6;
/** Shorter labels are too generic to compare. */
const MIN_LABEL_LENGTH = 3;
/** At most this many new suggestions per kind and run, so one run cannot flood review. */
export const MAX_NEW_SUGGESTIONS = 500;
/**
 * The next run compares records changed since this long before this run
 * started, so a write that committed while this run was reading is not
 * missed. Comparing a pair twice is harmless.
 */
const COMPARE_OVERLAP = '5 minutes';

export type ConsolidationStats = { supersededFacts: number; mergeSuggestions: number };

export type ConsolidateOptions = {
  /** Skip the workspace when its last run started less than this long ago (Postgres interval). */
  minInterval?: string;
  /** Overrides MAX_NEW_SUGGESTIONS (tests). */
  maxNewSuggestions?: number;
};

/**
 * Runs the consolidator for one workspace in one transaction. Returns null
 * when another worker holds the workspace or ran it within `minInterval`.
 */
export async function consolidateWorkspace(
  sql: Sql,
  workspaceId: string,
  options: ConsolidateOptions = {},
): Promise<ConsolidationStats | null> {
  return inWorkspace(sql, workspaceId, async (tx) => {
    if (!(await tryLockConsolidator(tx, workspaceId))) return null;
    const [last] = await tx<{ compared_until: Date | null; due: boolean }[]>`
      select compared_until,
        ${options.minInterval ?? null}::interval is null
          or started_at < now() - ${options.minInterval ?? null}::interval as due
      from consolidator_runs where workspace_id = ${workspaceId}`;
    if (last && !last.due) return null;

    const since = last?.compared_until ?? null;
    const supersededFacts = await supersedeDuplicateFacts(tx, workspaceId, since);
    const merges = await suggestMerges(
      tx,
      workspaceId,
      since,
      options.maxNewSuggestions ?? MAX_NEW_SUGGESTIONS,
    );
    const stats: ConsolidationStats = { supersededFacts, mergeSuggestions: merges.added };
    // A capped run leaves pairs unsuggested, so the next run compares the
    // same records again instead of moving on (all of them after a first run).
    const comparedUntil = merges.capped
      ? tx`coalesce(${since}::timestamptz, 'epoch')`
      : tx`now() - ${COMPARE_OVERLAP}::interval`;
    await tx`
      insert into consolidator_runs (workspace_id, started_at, compared_until, stats)
      values (${workspaceId}, now(), ${comparedUntil}, ${tx.json(stats)})
      on conflict (workspace_id) do update
        set started_at = excluded.started_at, compared_until = excluded.compared_until,
          stats = excluded.stats`;
    return stats;
  });
}

/**
 * Pairs of (duplicate, canonical) among current facts of live records: not
 * retracted, not superseded, resting on a live source. The canonical fact
 * of a group is its oldest. `scope` narrows which facts are compared.
 */
async function duplicatePairs(
  tx: Tx,
  workspaceId: string,
  scope: Fragment,
): Promise<{ id: string; canonical: string }[]> {
  return tx<{ id: string; canonical: string }[]>`
    with current as (
      select f.id, f.record_id, f.created_at, f.valid_from, f.valid_to,
        lower(regexp_replace(btrim(f.content), '\\s+', ' ', 'g')) as norm,
        exists (select 1 from fact_sources s where s.fact_id = f.id) as cites
      from facts f
      join records r on r.id = f.record_id and r.deleted_at is null
      where f.workspace_id = ${workspaceId} and f.deleted_at is null and f.superseded_by is null
        and f.replaced_at is null and ${scope}
        and ${supportedFact(tx, tx`f.id`)}
    ),
    grouped as (
      select id, first_value(id) over (
        partition by record_id, norm, valid_from, valid_to
        -- A fact that cites nothing never loses its support, so it is kept.
        order by cites, created_at, id) as canonical
      from current
    )
    select id, canonical from grouped where id <> canonical order by canonical, id`;
}

/**
 * Supersedes exact duplicate facts with their canonical fact. Returns how
 * many. After the first run, only records that gained a fact or changed
 * (a merge moves facts) since `since` can have new duplicates.
 */
async function supersedeDuplicateFacts(
  tx: Tx,
  workspaceId: string,
  since: Date | null,
): Promise<number> {
  const changed =
    since === null
      ? tx`true`
      : tx`f.record_id in (
          select id from records where workspace_id = ${workspaceId} and updated_at > ${since}
          union
          select record_id from facts where workspace_id = ${workspaceId} and created_at > ${since})`;
  const found = await duplicatePairs(tx, workspaceId, changed);
  if (found.length === 0) return 0;
  // Lock the facts, then find the pairs again: a fact retracted meanwhile
  // must neither be superseded nor become a canonical fact.
  const ids = [...new Set(found.flatMap((p) => [p.id, p.canonical]))].sort();
  await tx`select id from facts where id = any(${ids}::uuid[]) order by id for update`;
  const pairs = await duplicatePairs(tx, workspaceId, tx`f.id = any(${ids}::uuid[])`);
  if (pairs.length === 0) return 0;

  const duplicates = pairs.map((p) => p.id);
  const canonicals = pairs.map((p) => p.canonical);
  await tx`
    insert into fact_sources (workspace_id, fact_id, source_record_id, quote)
    select distinct ${workspaceId}::uuid, p.canonical, s.source_record_id, s.quote
    from unnest(${duplicates}::uuid[], ${canonicals}::uuid[]) as p(id, canonical)
    join fact_sources s on s.fact_id = p.id and s.source_record_id is not null
    -- A fact that cites nothing rests on its actor; citations would make it
    -- depend on events it never needed (2.1).
    where exists (select 1 from fact_sources own where own.fact_id = p.canonical)
      and not exists (
      select 1 from fact_sources c
      where c.fact_id = p.canonical and c.source_record_id = s.source_record_id
        and c.quote is not distinct from s.quote)`;
  await tx`
    update facts f set superseded_by = p.canonical
    from unnest(${duplicates}::uuid[], ${canonicals}::uuid[]) as p(id, canonical)
    where f.id = p.id`;
  return pairs.length;
}

/**
 * Suggests merges for live records changed since `since` (all records on a
 * first run): shared identifiers first, then similar labels, at most `cap`
 * new pairs of each kind. The pair is stored in sorted order. A pair that
 * already has a row (pending or decided) is skipped before the cap, so it
 * neither uses the budget nor is suggested again. `capped` is true when a
 * kind reached the cap and pairs may be left.
 */
async function suggestMerges(
  tx: Tx,
  workspaceId: string,
  since: Date | null,
  cap: number,
): Promise<{ added: number; capped: boolean }> {
  const changed = () => (since === null ? tx`true` : tx`a.updated_at > ${since}`);
  const entity = tx`a.object_type_id in (
    select id from object_types where workspace_id = ${workspaceId} and class = 'entity')`;
  const isNew = (a: Fragment, b: Fragment) => tx`not exists (
    select 1 from merge_suggestions m
    where m.workspace_id = ${workspaceId} and m.record_a_id = ${a} and m.record_b_id = ${b})`;
  // Derive URL evidence from current winning values, including old records:
  // persisted domain identifiers intentionally remain broad for lookup/search.
  // Use the existing domain index to narrow the read to changed records and
  // their possible counterparts. An idle incremental run reads no link values.
  // Domains only prefilter candidates; full URL keys decide whether they match.
  const links = await tx<{ id: string; value: LinksValue | null }[]>`
    with changed_domains as (
      select distinct a.object_type_id, i.value
      from records a
      join record_identifiers i on i.record_id = a.id and i.kind = 'domain'
      where a.workspace_id = ${workspaceId} and a.deleted_at is null
        and ${changed()} and ${entity}
    )
    select r.id, r.data -> f.key as value
    from records r
    join fields f on f.object_type_id = r.object_type_id
      and f.workspace_id = r.workspace_id and f.type = 'links' and f.status = 'active'
    join object_types o on o.id = r.object_type_id and o.class = 'entity'
    where r.workspace_id = ${workspaceId} and r.deleted_at is null
      and r.data -> f.key is not null
      and exists (
        select 1 from record_identifiers i
        join changed_domains d on d.value = i.value and d.object_type_id = r.object_type_id
        where i.workspace_id = ${workspaceId} and i.record_id = r.id and i.kind = 'domain')`;
  const urlRecords: string[] = [];
  const urlKeys: string[] = [];
  for (const { id, value } of links) {
    if (!value) continue;
    const keys = new Set(
      [value.primary, ...(value.additional ?? [])]
        .flatMap((link) => (link ? [duplicateUrlKey(link.url)] : []))
        .filter((key): key is string => key !== null),
    );
    for (const key of keys) {
      urlRecords.push(id);
      urlKeys.push(key);
    }
  }
  const shared = await tx`
    with identifiers as (
      select record_id, kind, value from record_identifiers
      where workspace_id = ${workspaceId} and kind in ('email', 'phone')
      union all
      -- Keep the existing "shared domain" review reason for URL evidence.
      select record_id, 'domain', value
      from unnest(${urlRecords}::uuid[], ${urlKeys}::text[]) as urls(record_id, value)
    )
    insert into merge_suggestions (workspace_id, record_a_id, record_b_id, reason, status)
    select ${workspaceId}::uuid, pair.a, pair.b, 'shared ' || pair.kind, 'pending'
    from (
      select distinct on (least(x.record_id, y.record_id), greatest(x.record_id, y.record_id))
        least(x.record_id, y.record_id) as a, greatest(x.record_id, y.record_id) as b, x.kind
      from records a
      join identifiers x on x.record_id = a.id
      join identifiers y on y.kind = x.kind
        and y.value = x.value and y.record_id <> x.record_id
      join records b on b.id = y.record_id and b.deleted_at is null
        and b.object_type_id = a.object_type_id
      where a.workspace_id = ${workspaceId} and a.deleted_at is null and ${changed()}
        and ${entity}
        and ${isNew(tx`least(x.record_id, y.record_id)`, tx`greatest(x.record_id, y.record_id)`)}
      order by least(x.record_id, y.record_id), greatest(x.record_id, y.record_id),
        array_position(array['email', 'phone', 'domain'], x.kind)
      limit ${cap}
    ) pair
    on conflict (workspace_id, record_a_id, record_b_id) do nothing
    returning id`;

  await tx`select set_config('pg_trgm.similarity_threshold', ${String(NAME_SIMILARITY)}, true)`;
  const similar = await tx`
    insert into merge_suggestions (workspace_id, record_a_id, record_b_id, reason, status)
    select ${workspaceId}::uuid, pair.a, pair.b, 'similar names', 'pending'
    from (
      select distinct least(a.id, b.id) as a, greatest(a.id, b.id) as b
      from records a
      join records b on b.workspace_id = a.workspace_id and b.object_type_id = a.object_type_id
        and b.id <> a.id and b.deleted_at is null and b.label % a.label
        and length(btrim(b.label)) >= ${MIN_LABEL_LENGTH}
        -- Alike labels about different records are different records.
        and not exists (
          select 1 from record_links la
          join record_links lb on lb.workspace_id = la.workspace_id and lb.field_id = la.field_id
            and lb.source_record_id = b.id and lb.target_record_id <> la.target_record_id
            and not lb.is_collection
          join fields f on f.workspace_id = la.workspace_id and f.id = la.field_id
            and f.status = 'active'
          join records ta on ta.id = la.target_record_id and ta.deleted_at is null
          join records tb on tb.id = lb.target_record_id and tb.deleted_at is null
          where la.workspace_id = ${workspaceId} and la.source_record_id = a.id
            and not la.is_collection)
      where a.workspace_id = ${workspaceId} and a.deleted_at is null and ${changed()}
        and ${entity}
        and length(btrim(a.label)) >= ${MIN_LABEL_LENGTH}
        and ${isNew(tx`least(a.id, b.id)`, tx`greatest(a.id, b.id)`)}
      order by 1, 2
      limit ${cap}
    ) pair
    on conflict (workspace_id, record_a_id, record_b_id) do nothing
    returning id`;
  const added = [...shared, ...similar].map((row) => row.id as string);
  // Each insert chose its pairs from its statement's snapshot. A delete or
  // merge that commits during that statement has already closed the
  // suggestions it could see, and the foreign key only needs the soft-deleted
  // row to exist. The foreign key's check key-share-locks both records until
  // commit, so a later delete or merge (which locks them for update) waits
  // and then sees these rows; this fresh statement drops the rows whose
  // record died before that.
  const dropped =
    added.length === 0
      ? []
      : await tx`
      delete from merge_suggestions m
      where m.id = any(${added}::uuid[])
        and exists (select 1 from records r
          where r.id in (m.record_a_id, m.record_b_id) and r.deleted_at is not null)
      returning m.id`;
  return {
    added: added.length - dropped.length,
    capped: shared.length >= cap || similar.length >= cap,
  };
}
