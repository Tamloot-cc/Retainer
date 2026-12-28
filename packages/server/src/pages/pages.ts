import type { PageFile } from '@retainer/shared';
import {
  type CreatePageInput,
  type DeletedPage,
  PAGE_LIMITS,
  type PageDetail,
  type PagePreview,
  type PageSource,
  type PageSummary,
  type PagesPage,
  type PreviewPageInput,
  type PublishedPage,
  type RecordReference,
  type SavedPage,
  type UpdatePageInput,
} from '@retainer/shared';
import type { Caller } from '../caller.js';
import type { StoredPageField } from '../db/schema.js';
import { jsonValue, type Tx } from '../db/tx.js';
import { AppError, notFound } from '../errors.js';
import { claimIdempotencyKey, requestHash, storeIdempotentResult } from '../idempotency.js';
import { findLiveRecord } from '../records/read.js';
import { references } from '../records/references.js';
import type { CompiledSchema } from '../schema/compiled.js';
import { stableJson } from '../stable-json.js';
import { inPages, type PagesHost, type PagesScope, pageScreen, requireOrigin } from './access.js';
import { before, pageOf, readCursor } from './cursor.js';
import { applyEdits, checkSource, sourcePart, sourceWarnings } from './document.js';
import {
  fieldProblems,
  likelyRecord,
  objectGone,
  presentFields,
  readShown,
  type StoredFields,
  storeFields,
} from './fields.js';
import { keepFiles, storeFiles, uploadedHtml } from './files.js';
import { openLinks, presentLink } from './links.js';
import { mergedIds, pageRecords } from './records.js';
import { type DeletionRow, deletedFilter, deletionOf, requireRestorable } from './state.js';
import { newToken } from './tokens.js';
import {
  countLinks,
  countOpening,
  loadDraft,
  loadVersion,
  lockPage,
  type PageRow,
  publishLocked,
  type Source,
  useVersion,
} from './versions.js';

/** The newest versions a page lists. The live one is always listed too. */
const VERSIONS_SHOWN = 100;

type SummaryRow = Omit<PageRow, 'previewed_record_id'> & {
  fields: StoredPageField[];
  files: PageFile[];
  published_revision: number | null;
  link_count: number;
  submission_count: number;
};

function summary(schema: CompiledSchema, row: SummaryRow): PageSummary {
  const deleted = deletionOf(row);
  return {
    id: row.id,
    title: row.title,
    ...presentFields(schema, row),
    files: row.files,
    state: row.published ? 'published' : row.version === null ? 'draft' : 'unpublished',
    revision: row.revision,
    version: row.version,
    unpublishedChanges: row.revision !== row.published_revision,
    linkCount: row.link_count,
    submissionCount: row.submission_count,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    ...(deleted ? { deleted } : {}),
  };
}

const summaryColumns = (tx: Tx) => tx`
  p.id, p.title, p.object_id, p.fields, p.files, p.revision, p.version, p.published, p.created_by,
  p.updated_by, p.created_at, p.updated_at, p.deleted_at, p.deleted_by,
  (select v.revision from page_versions v where v.workspace_id = p.workspace_id
    and v.page_id = p.id and v.version = p.version) as published_revision,
  (select count(*)::int from page_links l where l.page_id = p.id and l.revoked_at is null)
    as link_count,
  (select count(*)::int from page_submissions s where s.page_id = p.id and s.deleted_at is null)
    as submission_count`;

async function loadSummary({ tx, schema }: PagesScope, host: PagesHost, id: string) {
  const [row] = await tx<SummaryRow[]>`
    select ${summaryColumns(tx)} from pages p where p.id = ${id}`;
  if (!row) throw notFound('page', { id });
  return { ...summary(schema, row), ...(await pageScreen(tx, host, id)) };
}

async function detail(scope: PagesScope, host: PagesHost, id: string): Promise<PageDetail> {
  const { tx, schema } = scope;
  const page = await loadSummary(scope, host, id);
  const versions = await tx<
    {
      version: number;
      title: string;
      object_id: string | null;
      revision: number;
      published_by: PageDetail['createdBy'];
      published_at: Date;
    }[]
  >`select version, title, object_id, revision, published_by, published_at
    from page_versions where page_id = ${id} and (version = ${page.version} or version >
      (select max(version) from page_versions where page_id = ${id}) - ${VERSIONS_SHOWN}::int)
    order by version desc`;
  const [count] = await tx<{ versions: number }[]>`
    select count(*)::int as versions from page_versions where page_id = ${id}`;
  return {
    ...page,
    versions: versions.map((v) => ({
      version: v.version,
      title: v.title,
      object: presentFields(schema, { object_id: v.object_id, fields: [] }).object,
      revision: v.revision,
      publishedBy: v.published_by,
      publishedAt: v.published_at.toISOString(),
    })),
    versionCount: count?.versions ?? 0,
  };
}

const warningsFor = (schema: CompiledSchema, row: Source) => [
  ...sourceWarnings(
    row.html,
    row.files.map(({ name }) => name),
  ),
  ...fieldProblems(schema, row),
];

const staleRevision = (page: Pick<PageRow, 'revision'>, sent: number) =>
  new AppError(
    409,
    'page_changed',
    `this page is at revision ${page.revision}, not ${sent}. Read it again, review what changed, then retry with revision ${page.revision}`,
    { revision: page.revision },
  );

/** Runs `create` once per key: a retry gets the page the first call made. */
async function once(
  { tx, caller }: PagesScope,
  key: string | undefined,
  request: unknown,
  create: () => Promise<string>,
): Promise<{ id: string; replayed: boolean }> {
  if (key === undefined) return { id: await create(), replayed: false };
  const claim = await claimIdempotencyKey(tx, caller, 'create_page', key, requestHash(request));
  if (claim.kind === 'replay') return { id: (claim.result as { id: string }).id, replayed: true };
  const id = await create();
  await storeIdempotentResult(tx, claim.id, { id });
  return { id, replayed: false };
}

/** The published pages a plan may be allowed to link to, and what fills each one. */
export async function publishedPages(tx: Tx, schema: CompiledSchema, ids?: readonly string[]) {
  const rows = await tx<({ id: string; title: string } & StoredFields)[]>`
    select p.id, p.title, v.object_id, v.fields from pages p
    join page_versions v on v.page_id = p.id and v.version = p.version
    where p.published and p.deleted_at is null ${ids ? tx`and p.id = any(${ids}::uuid[])` : tx``}
    order by p.title, p.id`;
  return rows.map((row) => ({ id: row.id, title: row.title, ...presentFields(schema, row) }));
}

/**
 * Pages, newest first. With `record`, those filled from its type, each with its
 * open link to that record: what its links show decides, or the draft before one exists.
 */
export function listPages(
  host: PagesHost,
  caller: Caller,
  options: {
    deleted?: boolean;
    record?: string | undefined;
    cursor?: string | undefined;
    limit: number;
  },
): Promise<PagesPage<PageSummary>> {
  return inPages(host, caller, 'read', async (scope) => {
    const { tx, schema } = scope;
    const { record } = options;
    const filters = { list: 'pages', deleted: !!options.deleted, record };
    const after = readCursor(options.cursor, filters);
    let object: string | undefined;
    if (record) {
      const { object_type_id } = await findLiveRecord(tx, caller.workspaceId, schema, record);
      object = schema.objectsById.get(object_type_id)?.state.universalId;
    }
    const rows = await tx<(SummaryRow & { stamp: string })[]>`
      select ${summaryColumns(tx)}, p.created_at::text as stamp from pages p
      where ${deletedFilter(tx, 'p', filters.deleted)}
        ${
          record
            ? tx`and ${object ?? null}::uuid = case when p.version is null then p.object_id else
                (select v.object_id from page_versions v where v.workspace_id = p.workspace_id
                  and v.page_id = p.id and v.version = p.version) end`
            : tx``
        }
        ${before(tx, 'p.created_at', 'p.id', after)}
      order by p.created_at desc, p.id desc limit ${options.limit + 1}`;
    if (!record) return pageOf(rows, options.limit, filters, (row) => summary(schema, row));
    const links = await openLinks(
      tx,
      rows.map((row) => row.id),
      await mergedIds(scope, record),
    );
    const records = await pageRecords(
      scope,
      [...links.values()].map((link) => link.record_id),
    );
    return pageOf(rows, options.limit, filters, (row) => {
      const link = links.get(row.id);
      return {
        ...summary(schema, row),
        link: link ? presentLink(link, records(link.record_id)) : null,
      };
    });
  });
}

/** One page. `source` adds the draft, or the version named, whole or in part. */
export function getPage(
  host: PagesHost,
  caller: Caller,
  id: string,
  options: {
    source?: boolean;
    version?: number | undefined;
    offset?: number | undefined;
    limit?: number | undefined;
  } = {},
): Promise<PageDetail> {
  return inPages(host, caller, 'read', async (scope) => {
    const { tx, schema } = scope;
    const page = await detail(scope, host, id);
    if (page.deleted) throw notFound('page', { id });
    if (!options.source) return page;
    const row =
      options.version === undefined
        ? await loadDraft(tx, id)
        : await loadVersion(tx, id, options.version);
    const source: PageSource = {
      title: row.title,
      ...presentFields(schema, row),
      files: row.files,
      ...sourcePart(row.html, options.offset, options.limit),
      revision: row.revision,
      version: options.version ?? null,
    };
    return { ...page, source };
  });
}

/**
 * The record a preview shows: the caller's, else the one last previewed, else
 * the recently updated one with the most listed fields filled.
 */
async function previewRecord(
  { tx, caller, schema }: PagesScope,
  page: PageRow,
  shown: StoredFields,
  asked: string | undefined,
) {
  const read = (id: string) => readShown(tx, caller.workspaceId, schema, shown, id);
  if (shown.object_id === null) {
    if (asked === undefined) return undefined;
    throw new AppError(
      422,
      'invalid_page_record',
      'this page is the same for everyone; leave record out, or give the page an object',
    );
  }
  if (objectGone(schema, shown)) return undefined;
  if (asked !== undefined) return read(asked);
  if (page.previewed_record_id) {
    try {
      return await read(page.previewed_record_id);
    } catch (error) {
      // It was deleted, or the page shows another object now. Pick again.
      if (!(error instanceof AppError) || error.code === 'page_data_too_large') throw error;
    }
  }
  const likely = await likelyRecord(tx, caller.workspaceId, schema, shown);
  return likely === undefined ? undefined : read(likely);
}

/** Keeps a copy of the page filled with one record, at an address that works for 15 minutes. */
async function makePreview(
  scope: PagesScope,
  origin: string,
  page: PageRow,
  shown: Source,
  { record: asked, version }: PreviewPageInput,
): Promise<PagePreview> {
  const { tx, caller, schema } = scope;
  const filled = await previewRecord(scope, page, shown, asked);
  if (filled && filled.id !== page.previewed_record_id)
    await tx`update pages set previewed_record_id = ${filled.id} where id = ${page.id}`;
  const data = filled?.data ?? {};
  const token = newToken();
  await tx`delete from page_previews where expires_at <= now()`;
  const [row] = await tx<{ expires_at: Date }[]>`
    insert into page_previews (workspace_id, page_id, token, html, files, data, created_by, expires_at)
    values (${caller.workspaceId}, ${page.id}, ${token}, ${shown.html}, ${tx.json(shown.files)},
      ${tx.json(jsonValue(data))},
      ${tx.json(caller.actor)}, now() + make_interval(mins => ${PAGE_LIMITS.previewMinutes}))
    returning expires_at`;
  if (!row) throw new Error('the preview insert returned no row');
  let record: RecordReference | null = null;
  if (filled) record = (await references(tx, schema, [filled.id]))[filled.id] ?? null;
  return {
    url: `${origin}/preview/${token}`,
    expiresAt: row.expires_at.toISOString(),
    revision: shown.revision,
    version: version ?? null,
    record,
    data,
    empty: filled?.empty ?? shown.fields.map(({ name }) => name),
  };
}

/** What every save answers with, so the agent can look at the page without another call. */
async function saved(
  scope: PagesScope,
  host: PagesHost,
  id: string,
  options: { record?: string | undefined; publish?: boolean | undefined },
): Promise<SavedPage> {
  const { tx, schema } = scope;
  if (options.publish) requireOrigin(host);
  const page = await lockPage(tx, id);
  const draft = await loadDraft(tx, id);
  const changes = options.publish ? await publishLocked(scope, page, draft) : [];
  return {
    ...(await loadSummary(scope, host, id)),
    preview: host.origin
      ? await makePreview(scope, host.origin, page, draft, { record: options.record })
      : null,
    warnings: [...warningsFor(schema, draft), ...changes],
  };
}

export async function createPage(
  host: PagesHost,
  caller: Caller,
  input: CreatePageInput,
  key?: string,
): Promise<SavedPage> {
  const html = input.file ? await uploadedHtml(host, caller, input.file) : (input.html ?? '');
  return inPages(host, caller, 'write', async (scope) => {
    const { tx, schema } = scope;
    const files = await storeFiles(scope, host, null, input.files ?? []);
    // By content: a retry may have uploaded the same files again, under other IDs.
    const request = {
      ...input,
      html,
      file: undefined,
      files: files.map(({ name, sha256 }) => ({ name, sha256 })),
    };
    const { id, replayed } = await once(scope, key, request, async () => {
      checkSource(html);
      const stored = storeFields(schema, { object_id: null, fields: [] }, input);
      const [row] = await tx<{ id: string }[]>`
        insert into pages (workspace_id, title, html, files, object_id, fields, created_by, updated_by)
        values (${caller.workspaceId}, ${input.title}, ${html}, ${tx.json(files)}, ${stored.object_id},
          ${tx.json(jsonValue(stored.fields))}, ${tx.json(caller.actor)}, ${tx.json(caller.actor)})
        returning id`;
      if (!row) throw new Error('the page insert returned no row');
      if (files.length) await keepFiles(tx, caller.workspaceId, row.id);
      return row.id;
    });
    // A replay changes nothing: the page may have been edited or unpublished since.
    return saved(scope, host, id, { record: input.record, publish: input.publish && !replayed });
  });
}

export async function updatePage(
  host: PagesHost,
  caller: Caller,
  id: string,
  input: UpdatePageInput,
): Promise<SavedPage> {
  const whole = input.file ? await uploadedHtml(host, caller, input.file) : input.html;
  return inPages(host, caller, 'write', async (scope) => {
    const { tx, schema } = scope;
    const page = await lockPage(tx, id);
    if (page.revision !== input.revision) throw staleRevision(page, input.revision);
    const draft = await loadDraft(tx, id);
    const html = input.edits ? applyEdits(draft.html, input.edits) : (whole ?? draft.html);
    if (html !== draft.html) checkSource(html);
    const next = {
      title: input.title ?? draft.title,
      html,
      files: input.files ? await storeFiles(scope, host, id, input.files) : draft.files,
      ...storeFields(schema, { object_id: draft.object_id, fields: draft.fields }, input),
    };
    const newFiles = stableJson(next.files) !== stableJson(draft.files);
    // Saving the same draft again is not a change waiting to be published.
    const changed =
      next.title !== draft.title ||
      next.html !== draft.html ||
      next.object_id !== draft.object_id ||
      stableJson(next.fields) !== stableJson(draft.fields) ||
      newFiles;
    if (changed)
      await tx`update pages set title = ${next.title},
        ${next.html === draft.html ? tx`` : tx`html = ${next.html},`}
        object_id = ${next.object_id}, fields = ${tx.json(jsonValue(next.fields))},
        files = ${tx.json(next.files)},
        revision = revision + 1, updated_by = ${tx.json(caller.actor)},
        updated_at = clock_timestamp() where id = ${id}`;
    if (newFiles) await keepFiles(tx, caller.workspaceId, id);
    return saved(scope, host, id, input);
  });
}

/** Shows the draft or a version, filled with one record. Anyone who may read the page may look. */
export function previewPage(
  host: PagesHost,
  caller: Caller,
  id: string,
  input: PreviewPageInput,
): Promise<PagePreview> {
  return inPages(host, caller, 'read', async (scope) => {
    const { tx } = scope;
    const origin = requireOrigin(host);
    // Locked, so a deletion clears this preview or is seen by it.
    const page = await lockPage(tx, id);
    const shown =
      input.version === undefined
        ? await loadDraft(tx, id)
        : await loadVersion(tx, id, input.version);
    return makePreview(scope, origin, page, shown, input);
  });
}

async function published(
  scope: PagesScope,
  host: PagesHost,
  id: string,
  warnings: string[],
): Promise<PublishedPage> {
  return {
    ...(await loadSummary(scope, host, id)),
    linkCount: (await countOpening(scope.tx, id)).open,
    warnings,
  };
}

/** Makes the draft revision live on every link, and reopens the links of an unpublished page. */
export function publishPage(
  host: PagesHost,
  caller: Caller,
  id: string,
  revision: number,
): Promise<PublishedPage> {
  return inPages(host, caller, 'write', async (scope) => {
    requireOrigin(host);
    const page = await lockPage(scope.tx, id);
    if (page.revision !== revision) throw staleRevision(page, revision);
    const draft = await loadDraft(scope.tx, id);
    const changes = await publishLocked(scope, page, draft);
    return published(scope, host, id, [...warningsFor(scope.schema, draft), ...changes]);
  });
}

/** Makes an earlier version live on every link. The draft stays as it is. */
export function usePageVersion(
  host: PagesHost,
  caller: Caller,
  id: string,
  version: number,
): Promise<PublishedPage> {
  return inPages(host, caller, 'write', async (scope) => {
    requireOrigin(host);
    const page = await lockPage(scope.tx, id);
    return published(scope, host, id, await useVersion(scope, page, version));
  });
}

/** Pauses every link at once. */
export function unpublishPage(host: PagesHost, caller: Caller, id: string): Promise<PageDetail> {
  return inPages(host, caller, 'write', async (scope) => {
    const page = await lockPage(scope.tx, id);
    if (page.published) await scope.tx`update pages set published = false where id = ${id}`;
    return detail(scope, host, id);
  });
}

/** Hides a page with its history and answers. Deleting it again returns the first deletion. */
export function deletePage(
  host: PagesHost,
  caller: Caller,
  id: string,
): Promise<Omit<DeletedPage, 'undo'>> {
  return inPages(host, caller, 'write', async ({ tx }) => {
    let row: DeletionRow | undefined = await lockPage(tx, id, { deleted: true });
    if (!row.deleted_at) {
      [row] = await tx<DeletionRow[]>`
        update pages set published = false, deleted_at = clock_timestamp(),
          deleted_by = ${tx.json(caller.actor)} where id = ${id} returning deleted_at, deleted_by`;
      await tx`delete from page_previews where page_id = ${id}`;
    }
    const deletion = row && deletionOf(row);
    if (!deletion) throw new Error('the page was not deleted');
    const [answers] = await tx<{ count: number }[]>`
      select count(*)::int as count from page_submissions
      where page_id = ${id} and deleted_at is null`;
    return {
      id,
      ...deletion,
      affected: { links: await countLinks(tx, id), submissions: answers?.count ?? 0 },
    };
  });
}

/** Puts a page back unpublished, with its links and answers as they were. */
export function restorePage(host: PagesHost, caller: Caller, id: string): Promise<PageDetail> {
  return inPages(host, caller, 'write', async (scope) => {
    const deletion = deletionOf(await lockPage(scope.tx, id, { deleted: true }));
    if (deletion) {
      requireRestorable(deletion, 'page');
      await scope.tx`update pages set deleted_at = null, deleted_by = null where id = ${id}`;
    }
    return detail(scope, host, id);
  });
}
