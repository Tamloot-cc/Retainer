import type {
  Actor,
  DeletedPageSubmission,
  PageAnswer,
  PageSubmission,
  PageSubmissionDetail,
  PagesPage,
} from '@retainer/shared';
import type { Caller } from '../caller.js';
import type { Tx } from '../db/tx.js';
import { invalid, notFound } from '../errors.js';
import { inPages, type PagesHost, type PagesScope } from './access.js';
import { pageOf, readCursor } from './cursor.js';
import { deletedFilter, deletionOf, requireRestorable } from './deletion.js';
import { issuedIds, type LinkRecords, linkRecords } from './records.js';

const PREVIEW_ANSWERS = 3;
const PREVIEW_CHARACTERS = 200;

export type SubmissionFilters = {
  page?: string | undefined;
  /** A version of `page`. */
  version?: number | undefined;
  link?: string | undefined;
  /** The intended recipient or a context record. Merged records count as one. */
  record?: string | undefined;
  deleted?: boolean;
};

type SubmissionRow = {
  id: string;
  page_id: string;
  page_title: string;
  version: number;
  link_id: string;
  link_label: string | null;
  received_at: Date;
  answer_count: number;
  deleted_at: Date | null;
  deleted_by: Actor | null;
};

const submissionColumns = (tx: Tx) => tx`
  s.id, s.page_id, p.title as page_title, s.version, s.link_id, l.label as link_label,
  s.received_at, jsonb_array_length(s.answers) as answer_count, s.deleted_at, s.deleted_by`;
/** A deleted page hides its answers with it. */
const submissionTables = (tx: Tx) => tx`page_submissions s
  join pages p on p.id = s.page_id and p.deleted_at is null
  join page_links l on l.id = s.link_id`;

function present(row: SubmissionRow, { recipient, context }: LinkRecords) {
  const deleted = deletionOf(row);
  return {
    id: row.id,
    page: { id: row.page_id, title: row.page_title },
    version: row.version,
    link: {
      id: row.link_id,
      label: row.link_label,
      mode: recipient ? ('personalized' as const) : ('public' as const),
    },
    intendedRecipient: recipient,
    context,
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
    const { tx, schema } = scope;
    const bound = { list: 'submissions', ...filters, deleted: !!filters.deleted };
    const after = readCursor(options.cursor, bound);
    const records = filters.record ? await issuedIds(scope, filters.record) : undefined;
    const rows = await tx<(SubmissionRow & { stamp: string; preview: PageAnswer[] })[]>`
      select ${submissionColumns(tx)}, s.received_at::text as stamp,
        (select coalesce(jsonb_agg(jsonb_build_object(
            'name', left(a.value ->> 'name', ${PREVIEW_CHARACTERS}),
            'value', left(a.value ->> 'value', ${PREVIEW_CHARACTERS})) order by a.position), '[]')
          from jsonb_array_elements(s.answers) with ordinality a(value, position)
          where a.position <= ${PREVIEW_ANSWERS}) as preview
      from ${submissionTables(tx)}
      where ${deletedFilter(tx, 's', bound.deleted)}
        ${filters.page ? tx`and s.page_id = ${filters.page}` : tx``}
        ${filters.version === undefined ? tx`` : tx`and s.version = ${filters.version}`}
        ${filters.link ? tx`and s.link_id = ${filters.link}` : tx``}
        ${
          records
            ? tx`and s.link_id in (select r.link_id from page_link_records r
                where r.record_id = any(${records}::uuid[]))`
            : tx``
        }
        ${after ? tx`and (s.received_at, s.id) < (${after.stamp}::timestamptz, ${after.id}::uuid)` : tx``}
      order by s.received_at desc, s.id desc limit ${options.limit + 1}`;
    const linked = await linkRecords(tx, schema, [...new Set(rows.map((row) => row.link_id))]);
    return pageOf(rows, options.limit, bound, (row) => ({
      ...present(row, linked(row.link_id)),
      preview: row.preview,
    }));
  });
}

async function load({ tx, schema }: PagesScope, id: string): Promise<PageSubmissionDetail> {
  const [row] = await tx<(SubmissionRow & { answers: PageAnswer[] })[]>`
    select ${submissionColumns(tx)}, s.answers from ${submissionTables(tx)}
    where s.id = ${id} and s.deleted_at is null`;
  if (!row) throw notFound('page submission', { id });
  const linked = await linkRecords(tx, schema, [row.link_id]);
  return { ...present(row, linked(row.link_id)), answers: row.answers };
}

export const getPageSubmission = (
  host: PagesHost,
  caller: Caller,
  id: string,
): Promise<PageSubmissionDetail> => inPages(host, caller, 'read', (scope) => load(scope, id));

type DeletionRow = { deleted_at: Date | null; deleted_by: Actor | null };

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
): Promise<DeletedPageSubmission> {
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
      undo: `POST /v1/page-submissions/${id}/restore before ${deletion.restoreBy}`,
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
