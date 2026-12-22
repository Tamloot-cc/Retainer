import {
  type Actor,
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
  type SavedPage,
  type UpdatePageInput,
} from '@retainer/shared';
import type { Caller } from '../caller.js';
import type { StoredPageParameter } from '../db/schema.js';
import { jsonValue, type Tx } from '../db/tx.js';
import { AppError, notFound } from '../errors.js';
import { claimIdempotencyKey, requestHash, storeIdempotentResult } from '../idempotency.js';
import type { CompiledSchema } from '../schema/compiled.js';
import { stableJson } from '../stable-json.js';
import {
  inPages,
  type PagesHost,
  type PagesScope,
  requireOrigin,
  requirePublisher,
} from './access.js';
import { pageOf, readCursor } from './cursor.js';
import { deletedFilter, deletionOf, requireRestorable } from './deletion.js';
import { checkSource, sourceWarnings } from './document.js';
import {
  boundedData,
  parameterProblems,
  personalize,
  presentParameters,
  requireParameters,
  storeParameters,
} from './parameters.js';
import { newToken } from './tokens.js';

const VERSIONS_SHOWN = 100;

export type PageRow = {
  id: string;
  title: string;
  html: string;
  parameters: StoredPageParameter[];
  revision: number;
  version: number | null;
  published: boolean;
  created_by: Actor;
  updated_by: Actor;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
  deleted_by: Actor | null;
};
type SummaryRow = Omit<PageRow, 'html' | 'parameters'> & { published_revision: number | null };

function summary(row: SummaryRow): PageSummary {
  const deleted = deletionOf(row);
  return {
    id: row.id,
    title: row.title,
    state: row.published ? 'published' : row.version === null ? 'draft' : 'unpublished',
    revision: row.revision,
    version: row.version,
    unpublishedEdits: row.revision !== row.published_revision,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    ...(deleted ? { deleted } : {}),
  };
}

const summaryColumns = (tx: Tx) => tx`
  p.id, p.title, p.revision, p.version, p.published, p.created_by, p.updated_by, p.created_at,
  p.updated_at, p.deleted_at, p.deleted_by,
  (select v.revision from page_versions v where v.workspace_id = p.workspace_id
    and v.page_id = p.id and v.version = p.version) as published_revision`;

/**
 * Locks a page for a change. Everything that closes a page updates this row,
 * and intake holds it shared, so an answer commits wholly before or after.
 */
export async function lockPage(
  tx: Tx,
  id: string,
  options: { deleted?: boolean } = {},
): Promise<PageRow> {
  const [row] = await tx<PageRow[]>`select * from pages where id = ${id} for no key update`;
  if (!row || (row.deleted_at && !options.deleted)) throw notFound('page', { id });
  return row;
}

/** Links that can still open once their page is published. */
export const openLink = (tx: Tx, alias: string) => {
  const link = tx.unsafe(alias);
  return tx`${link}.revoked_at is null
    and (${link}.expires_at is null or ${link}.expires_at > clock_timestamp())`;
};

async function detail(tx: Tx, id: string): Promise<PageDetail> {
  const [row] = await tx<(SummaryRow & { version_count: number; submission_count: number })[]>`
    select ${summaryColumns(tx)},
      (select count(*)::int from page_versions v where v.page_id = p.id) as version_count,
      (select count(*)::int from page_submissions s where s.page_id = p.id and s.deleted_at is null)
        as submission_count
    from pages p where p.id = ${id}`;
  if (!row) throw notFound('page', { id });
  const versions = await tx<
    {
      version: number;
      title: string;
      revision: number;
      published_by: Actor;
      published_at: Date;
      open_links: number;
    }[]
  >`select v.version, v.title, v.revision, v.published_by, v.published_at,
      (select count(*)::int from page_links l where l.page_id = v.page_id
        and l.version = v.version and ${openLink(tx, 'l')}) as open_links
    from page_versions v where v.page_id = ${id} order by v.version desc limit ${VERSIONS_SHOWN}`;
  return {
    ...summary(row),
    versions: versions.map((v) => ({
      version: v.version,
      title: v.title,
      revision: v.revision,
      publishedBy: v.published_by,
      publishedAt: v.published_at.toISOString(),
      openLinks: v.open_links,
    })),
    versionCount: row.version_count,
    submissionCount: row.submission_count,
  };
}

const warningsFor = (
  schema: CompiledSchema,
  row: { html: string; parameters: StoredPageParameter[] },
) => [
  ...sourceWarnings(row.html),
  ...parameterProblems(schema, row.parameters).map((issue) => issue.message),
];

export type VersionRow = Pick<PageRow, 'title' | 'html' | 'parameters' | 'revision'> & {
  version: number;
};

export async function loadVersion(tx: Tx, page: string, version: number): Promise<VersionRow> {
  const [row] = await tx<VersionRow[]>`
    select version, title, html, parameters, revision from page_versions
    where page_id = ${page} and version = ${version}`;
  if (!row) throw notFound(`version ${version} of this page`, { id: page, version });
  return row;
}

const staleRevision = (page: Pick<PageRow, 'revision'>, sent: number) =>
  new AppError(
    409,
    'page_changed',
    `this page is at revision ${page.revision}, not ${sent}. Read it again, review what changed, then retry with revision ${page.revision}`,
    { revision: page.revision },
  );

/** Runs `create` once per key: a retry gets the page or link the first call made. */
export async function once(
  scope: PagesScope,
  operation: string,
  key: string | undefined,
  request: unknown,
  create: () => Promise<string>,
): Promise<string> {
  if (key === undefined) return create();
  const { tx, caller } = scope;
  const claim = await claimIdempotencyKey(tx, caller, operation, key, requestHash(request));
  // Only the ID is stored: a replay reads the current state and never keeps a URL.
  if (claim.kind === 'replay') return (claim.result as { id: string }).id;
  const id = await create();
  await storeIdempotentResult(tx, claim.id, { id });
  return id;
}

export function listPages(
  host: PagesHost,
  caller: Caller,
  options: { deleted?: boolean; cursor?: string | undefined; limit: number },
): Promise<PagesPage<PageSummary>> {
  return inPages(host, caller, 'read', async ({ tx }) => {
    const filters = { list: 'pages', deleted: !!options.deleted };
    const after = readCursor(options.cursor, filters);
    const rows = await tx<(SummaryRow & { stamp: string })[]>`
      select ${summaryColumns(tx)}, p.created_at::text as stamp from pages p
      where ${deletedFilter(tx, 'p', filters.deleted)}
        ${after ? tx`and (p.created_at, p.id) < (${after.stamp}::timestamptz, ${after.id}::uuid)` : tx``}
      order by p.created_at desc, p.id desc limit ${options.limit + 1}`;
    return pageOf(rows, options.limit, filters, summary);
  });
}

/** One page. `source` adds the draft, or the version named. */
export function getPage(
  host: PagesHost,
  caller: Caller,
  id: string,
  options: { source?: boolean; version?: number | undefined } = {},
): Promise<PageDetail> {
  return inPages(host, caller, 'read', async ({ tx, schema }) => {
    const page = await detail(tx, id);
    if (page.deleted) throw notFound('page', { id });
    if (!options.source) return page;
    let row: Omit<VersionRow, 'version'>;
    if (options.version === undefined) {
      const [draft] = await tx<PageRow[]>`select * from pages where id = ${id}`;
      if (!draft) throw notFound('page', { id });
      row = draft;
    } else row = await loadVersion(tx, id, options.version);
    const source: PageSource = {
      title: row.title,
      html: row.html,
      parameters: presentParameters(schema, row.parameters),
      revision: row.revision,
      version: options.version ?? null,
    };
    return { ...page, source };
  });
}

export function createPage(
  host: PagesHost,
  caller: Caller,
  input: CreatePageInput,
  key?: string,
): Promise<SavedPage> {
  return inPages(host, caller, 'write', async (scope) => {
    const { tx, schema } = scope;
    const id = await once(scope, 'create_page', key, input, async () => {
      checkSource(input.html);
      const parameters = storeParameters(schema, input.parameters ?? []);
      const [row] = await tx<{ id: string }[]>`
        insert into pages (workspace_id, title, html, parameters, created_by, updated_by)
        values (${caller.workspaceId}, ${input.title}, ${input.html},
          ${tx.json(jsonValue(parameters))}, ${tx.json(caller.actor)}, ${tx.json(caller.actor)})
        returning id`;
      if (!row) throw new Error('the page insert returned no row');
      return row.id;
    });
    const page = await lockPage(tx, id);
    return { ...(await detail(tx, id)), warnings: warningsFor(schema, page) };
  });
}

export function updatePage(
  host: PagesHost,
  caller: Caller,
  id: string,
  input: UpdatePageInput,
): Promise<SavedPage> {
  return inPages(host, caller, 'write', async ({ tx, schema }) => {
    const page = await lockPage(tx, id);
    if (page.revision !== input.revision) throw staleRevision(page, input.revision);
    if (input.html !== undefined) checkSource(input.html);
    const next = {
      title: input.title ?? page.title,
      html: input.html ?? page.html,
      parameters: input.parameters ? storeParameters(schema, input.parameters) : page.parameters,
    };
    // Saving the same draft again is not an edit waiting to be published.
    const changed =
      next.title !== page.title ||
      next.html !== page.html ||
      stableJson(next.parameters) !== stableJson(page.parameters);
    if (changed)
      await tx`update pages set title = ${next.title}, html = ${next.html},
        parameters = ${tx.json(jsonValue(next.parameters))}, revision = revision + 1,
        updated_by = ${tx.json(caller.actor)}, updated_at = clock_timestamp() where id = ${id}`;
    return { ...(await detail(tx, id)), warnings: warningsFor(schema, next) };
  });
}

/** Snapshots a draft or version with its resolved data, and returns a URL for it. */
export function previewPage(
  host: PagesHost,
  caller: Caller,
  id: string,
  input: PreviewPageInput,
): Promise<PagePreview> {
  return inPages(host, caller, 'write', async (scope) => {
    const { tx, schema } = scope;
    const origin = requireOrigin(host);
    // Locked, so a deletion clears this preview or is seen by it.
    const page = await lockPage(tx, id);
    if (input.revision !== undefined && input.revision !== page.revision)
      throw staleRevision(page, input.revision);
    const shown = input.version === undefined ? page : await loadVersion(tx, id, input.version);
    const personal = input.inputs ?? input.recipient ?? input.context;
    const data = personal
      ? (await personalize(scope, shown.parameters, input)).data
      : boundedData(input.data ?? {});
    const token = newToken();
    await tx`delete from page_previews where expires_at <= now()`;
    const [row] = await tx<{ expires_at: Date }[]>`
      insert into page_previews (workspace_id, page_id, token, html, data, created_by, expires_at)
      values (${caller.workspaceId}, ${id}, ${token}, ${shown.html}, ${tx.json(jsonValue(data))},
        ${tx.json(caller.actor)}, now() + make_interval(mins => ${PAGE_LIMITS.previewMinutes}))
      returning expires_at`;
    if (!row) throw new Error('the preview insert returned no row');
    return {
      url: `${origin}/preview/${token}`,
      expiresAt: row.expires_at.toISOString(),
      revision: shown.revision,
      version: input.version ?? null,
      data,
      warnings: warningsFor(schema, shown),
    };
  });
}

const openLinksByVersion = (tx: Tx, id: string) => tx<{ version: number; links: number }[]>`
  select l.version, count(*)::int as links from page_links l
  where l.page_id = ${id} and ${openLink(tx, 'l')} group by l.version order by l.version desc`;

/**
 * Publishes the reviewed draft revision, and reopens a paused page's links on
 * the versions they were created from. Publishing a revision that is already
 * the newest version makes no second copy, so a retry is safe.
 */
export function publishPage(
  host: PagesHost,
  caller: Caller,
  id: string,
  revision: number,
): Promise<PublishedPage> {
  return inPages(host, caller, 'write', async (scope) => {
    const { tx, schema } = scope;
    requireOrigin(host);
    const page = await lockPage(tx, id);
    if (page.revision !== revision) throw staleRevision(page, revision);
    const publisher = await requirePublisher(scope, 'publish a page');
    requireParameters(schema, page.parameters);
    const newest = page.version === null ? undefined : await loadVersion(tx, id, page.version);
    let version = page.version;
    if (newest?.revision !== revision) {
      version = (version ?? 0) + 1;
      await tx`insert into page_versions
          (workspace_id, page_id, version, title, html, parameters, revision, published_by)
        values (${caller.workspaceId}, ${id}, ${version}, ${page.title}, ${page.html},
          ${tx.json(jsonValue(page.parameters))}, ${revision}, ${tx.json(publisher)})`;
    }
    if (!page.published || version !== page.version)
      await tx`update pages set published = true, version = ${version} where id = ${id}`;
    return {
      ...(await detail(tx, id)),
      warnings: warningsFor(schema, page),
      resumedLinks: page.published ? [] : [...(await openLinksByVersion(tx, id))],
    };
  });
}

/** Pauses every link at once. */
export function unpublishPage(host: PagesHost, caller: Caller, id: string): Promise<PageDetail> {
  return inPages(host, caller, 'write', async ({ tx }) => {
    const page = await lockPage(tx, id);
    if (page.published) await tx`update pages set published = false where id = ${id}`;
    return detail(tx, id);
  });
}

/** Hides a page with its history and answers. Deleting it again returns the first deletion. */
export function deletePage(host: PagesHost, caller: Caller, id: string): Promise<DeletedPage> {
  return inPages(host, caller, 'write', async ({ tx }) => {
    const page = await lockPage(tx, id, { deleted: true });
    if (!page.deleted_at) {
      const [row] = await tx<{ deleted_at: Date }[]>`
        update pages set published = false, deleted_at = clock_timestamp(),
          deleted_by = ${tx.json(caller.actor)} where id = ${id} returning deleted_at`;
      page.deleted_at = row?.deleted_at ?? null;
      page.deleted_by = caller.actor;
      await tx`delete from page_previews where page_id = ${id}`;
    }
    const deletion = deletionOf(page);
    if (!deletion) throw new Error('the page was not deleted');
    const [affected] = await tx<{ links: number; submissions: number }[]>`
      select (select count(*)::int from page_links where page_id = ${id}) as links,
        (select count(*)::int from page_submissions where page_id = ${id} and deleted_at is null)
          as submissions`;
    return {
      id,
      ...deletion,
      affected: affected ?? { links: 0, submissions: 0 },
      undo: `POST /v1/pages/${id}/restore before ${deletion.restoreBy}. The page comes back unpublished.`,
    };
  });
}

/** Puts a page back unpublished, with its links and answers as they were. */
export function restorePage(host: PagesHost, caller: Caller, id: string): Promise<PageDetail> {
  return inPages(host, caller, 'write', async ({ tx }) => {
    const deletion = deletionOf(await lockPage(tx, id, { deleted: true }));
    if (deletion) {
      requireRestorable(deletion, 'page');
      await tx`update pages set deleted_at = null, deleted_by = null where id = ${id}`;
    }
    return detail(tx, id);
  });
}
