import type {
  Actor,
  DeletedPageSubmission,
  PageAnswer,
  PageRecord,
  PageSubmission,
  PageSubmissionDetail,
  PagesPage,
} from '@retainer/shared';
import type { Caller } from '../caller.js';
import type { Tx } from '../db/tx.js';
import { invalid, notFound } from '../errors.js';
import { inPages, type PagesHost, type PagesScope } from './access.js';
import { before, pageOf, readCursor } from './cursor.js';
import { mergedIds, pageRecords } from './records.js';
import { type DeletionRow, deletedFilter, deletionOf, requireRestorable } from './state.js';

const PREVIEW_ANSWERS = 3;
const PREVIEW_CHARACTERS = 200;

export type SubmissionFilters = {
  page?: string | undefined;
  /** A version of `page`. */
  version?: number | undefined;
  link?: string | undefined;
  /** The record the link shows. Merged records count as one. */
  record?: string | undefined;
  deleted?: boolean;
};

type SubmissionRow = {
  id: string;
  page_id: string;
  page_title: string;
  version: number;
  link_id: string;
  record_id: string | null;
  received_at: Date;
  answer_count: number;
  deleted_at: Date | null;
  deleted_by: Actor | null;
};

const submissionColumns = (tx: Tx) => tx`
  s.id, s.page_id, p.title as page_title, s.version, s.link_id, l.record_id,
  s.received_at, jsonb_array_length(s.answers) as answer_count, s.deleted_at, s.deleted_by`;
/** A deleted page hides its answers with it. */
const submissionTables = (tx: Tx) => tx`page_submissions s
  join pages p on p.id = s.page_id and p.deleted_at is null
  join page_links l on l.id = s.link_id`;

function present(row: SubmissionRow, record: PageRecord | null) {
  const deleted = deletionOf(row);
  return {
    id: row.id,
    page: { id: row.page_id, title: row.page_title },
    version: row.version,
    link: { id: row.link_id },
    record,
    respondentVerified: false as const,
    receivedAt: row.received_at.toISOString(),
    answerCount: row.answer_count,
    ...(deleted ? { deleted } : {}),
  };
}

/** Answers across the workspace, newest first. */
export function listPageSubmissions(
  host: PagesHost,
  caller: Caller,
  filters: SubmissionFilters,
  options: { cursor?: string | undefined; limit: number },
): Promise<PagesPage<PageSubmission>> {
  if (filters.version !== undefined && filters.page === undefined)
    throw invalid('version filters within one page; send page too');
  return inPages(host, caller, 'read', async (scope) => {
    const { tx } = scope;
    const bound = { list: 'submissions', ...filters, deleted: !!filters.deleted };
    const after = readCursor(options.cursor, bound);
    const records = filters.record ? await mergedIds(scope, filters.record) : undefined;
    const rows = await tx<(SubmissionRow & { stamp: string; preview: PageAnswer[] })[]>`
      select ${submissionColumns(tx)}, s.received_at::text as stamp,
        (select coalesce(jsonb_agg(jsonb_build_object(
            'name', left(v.value ->> 'name', ${PREVIEW_CHARACTERS}),
            'value', left(v.value ->> 'value', ${PREVIEW_CHARACTERS})) order by a.position), '[]')
          from generate_series(1, least(${PREVIEW_ANSWERS}, jsonb_array_length(s.answers))) a(position),
            lateral (select s.answers -> (a.position - 1)) v(value)) as preview
      from ${submissionTables(tx)}
      where ${deletedFilter(tx, 's', bound.deleted)}
        ${filters.page ? tx`and s.page_id = ${filters.page}` : tx``}
        ${filters.version === undefined ? tx`` : tx`and s.version = ${filters.version}`}
        ${filters.link ? tx`and s.link_id = ${filters.link}` : tx``}
        ${records ? tx`and l.record_id = any(${records}::uuid[])` : tx``}
        ${before(tx, 's.received_at', 's.id', after)}
      order by s.received_at desc, s.id desc limit ${options.limit + 1}`;
    const recordOf = await pageRecords(
      scope,
      rows.map((row) => row.record_id),
    );
    return pageOf(rows, options.limit, bound, (row) => ({
      ...present(row, recordOf(row.record_id)),
      preview: row.preview,
    }));
  });
}

async function load(scope: PagesScope, id: string): Promise<PageSubmissionDetail> {
  const { tx } = scope;
  const [row] = await tx<
    (SubmissionRow & { answers: PageAnswer[]; data: Record<string, unknown> })[]
  >`
    select ${submissionColumns(tx)}, s.answers, s.data from ${submissionTables(tx)}
    where s.id = ${id} and s.deleted_at is null`;
  if (!row) throw notFound('page submission', { id });
  const recordOf = await pageRecords(scope, [row.record_id]);
  return { ...present(row, recordOf(row.record_id)), answers: row.answers, data: row.data };
}

export const getPageSubmission = (
  host: PagesHost,
  caller: Caller,
  id: string,
): Promise<PageSubmissionDetail> => inPages(host, caller, 'read', (scope) => load(scope, id));

async function lockSubmission(tx: Tx, id: string): Promise<DeletionRow> {
  const [row] = await tx<DeletionRow[]>`
    select s.deleted_at, s.deleted_by from page_submissions s
    join pages p on p.id = s.page_id and p.deleted_at is null
    where s.id = ${id} for no key update of s`;
  if (!row) throw notFound('page submission', { id });
  return row;
}

/** Hides an answer set. It keeps its retry identity, so a retry cannot bring it back. */
export function deletePageSubmission(
  host: PagesHost,
  caller: Caller,
  id: string,
): Promise<Omit<DeletedPageSubmission, 'undo'>> {
  return inPages(host, caller, 'write', async ({ tx }) => {
    let row: DeletionRow | undefined = await lockSubmission(tx, id);
    if (!row.deleted_at)
      [row] = await tx<DeletionRow[]>`
        update page_submissions set deleted_at = clock_timestamp(),
          deleted_by = ${tx.json(caller.actor)}
        where id = ${id} returning deleted_at, deleted_by`;
    const deletion = row && deletionOf(row);
    if (!deletion) throw new Error('the submission was not deleted');
    return {
      id,
      ...deletion,
    };
  });
}

export function restorePageSubmission(
  host: PagesHost,
  caller: Caller,
  id: string,
): Promise<PageSubmissionDetail> {
  return inPages(host, caller, 'write', async (scope) => {
    const deletion = deletionOf(await lockSubmission(scope.tx, id));
    if (deletion) {
      requireRestorable(deletion, 'submission');
      await scope.tx`update page_submissions set deleted_at = null, deleted_by = null
        where id = ${id}`;
    }
    return load(scope, id);
  });
}
