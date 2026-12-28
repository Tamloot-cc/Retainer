import { randomBytes } from 'node:crypto';
import type {
  Actor,
  PageLink,
  PageLinkStatus,
  PagesPage,
  SharedPage,
  SharePageInput,
} from '@retainer/shared';
import type { Caller } from '../caller.js';
import type { Tx } from '../db/tx.js';
import { AppError, invalid, notFound } from '../errors.js';
import { pageAddress } from '../page-address.js';
import { likeLiteral } from '../records/query.js';
import { referenceRows } from '../records/references.js';
import { inPages, type PagesHost, type PagesScope, requireOrigin } from './access.js';
import { before, pageOf, readCursor } from './cursor.js';
import { readShown, type StoredFields } from './fields.js';
import { mergedIds, pageRecords } from './records.js';
import { newSubmitRef, newToken } from './tokens.js';
import { linkOpens, loadDraft, lockPage, type PageRow, publishLocked } from './versions.js';

export type LinkRow = {
  id: string;
  page_id: string;
  page_title: string;
  opens: boolean;
  record_id: string | null;
  created_by: Actor;
  created_at: Date;
  last_answer_at: Date | null;
  revoked_at: Date | null;
  revoked_by: Actor | null;
};

/** Never the token: only `address` reads it. */
const linkColumns = (tx: Tx) => tx`
  l.id, l.page_id, p.title as page_title, ${linkOpens(tx)} as opens, l.record_id,
  l.created_by, l.created_at, l.revoked_at, l.revoked_by,
  (select max(s.received_at) from page_submissions s
    where s.link_id = l.id and s.deleted_at is null) as last_answer_at`;

const statusOf = (row: LinkRow): PageLinkStatus =>
  row.revoked_at ? 'stopped' : row.opens ? 'active' : 'paused';

export function presentLink(row: LinkRow, record: PageLink['record']): PageLink {
  return {
    id: row.id,
    page: { id: row.page_id, title: row.page_title },
    record,
    status: statusOf(row),
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
    lastAnswerAt: row.last_answer_at?.toISOString() ?? null,
    stoppedAt: row.revoked_at?.toISOString() ?? null,
    stoppedBy: row.revoked_by,
  };
}

/** The open link of each page to one record, under any ID merged into it. */
export async function openLinks(
  tx: Tx,
  pages: readonly string[],
  records: readonly string[] | null,
): Promise<Map<string, LinkRow>> {
  const rows = await tx<LinkRow[]>`
    select distinct on (l.page_id) ${linkColumns(tx)}
    from page_links l join pages p on p.id = l.page_id
    where l.page_id = any(${pages as string[]}::uuid[]) and l.revoked_at is null
      and ${records ? tx`l.record_id = any(${records as string[]}::uuid[])` : tx`l.record_id is null`}
    order by l.page_id, l.record_id is not distinct from ${records?.[0] ?? null}::uuid desc,
      l.created_at desc, l.id desc`;
  return new Map(rows.map((row) => [row.page_id, row]));
}

/**
 * Decides whether an automation may use the record a link shows, and throws if
 * it may not. It runs before anything is read from it, so a refusal says
 * nothing about it. It returns the live record the ID stands for, because a
 * merged one may be out of reach once the automation's limits apply.
 */
export type AuthorizeRecord = (record: string) => Promise<string>;

type LiveVersion = StoredFields & { revision: number };

async function liveVersion(tx: Tx, page: string): Promise<LiveVersion> {
  const [version] = await tx<LiveVersion[]>`
    select v.object_id, v.fields, v.revision from pages p
    join page_versions v on v.workspace_id = p.workspace_id and v.page_id = p.id
      and v.version = p.version
    where p.id = ${page}`;
  if (!version) throw new Error('the published version is missing');
  return version;
}

/** A link's address. Refused once it is stopped. */
async function address({ tx }: PagesScope, id: string, origin: string): Promise<string> {
  const [row] = await tx<{ token: string }[]>`
    select l.token from page_links l join pages p on p.id = l.page_id and p.deleted_at is null
    where l.id = ${id} and l.revoked_at is null`;
  if (!row)
    throw new AppError(
      409,
      'page_link_closed',
      'this link was stopped. Make another one with a new item',
    );
  return pageAddress(origin, row.token);
}

type PageState = Pick<PageRow, 'id' | 'version' | 'published' | 'revision'>;

/** What a page's links show for one record now, or why they show nothing. `id` is the live record. */
async function shownFor(
  { tx, caller, schema }: PagesScope,
  page: PageState,
  record: string | undefined,
  authorize?: AuthorizeRecord,
) {
  if (!page.published)
    throw new AppError(
      409,
      'page_not_published',
      `this page is ${page.version === null ? 'a draft' : 'unpublished'}, so its links do not open. Publish it first`,
      { revision: page.revision },
    );
  const version = await liveVersion(tx, page.id);
  const unpublishedChanges = page.revision !== version.revision;
  if (version.object_id === null) {
    // A link made while the page showed records still opens, so its record is still checked.
    const id = record && authorize ? await authorize(record) : (record ?? null);
    return { id, everyone: true, shown: { data: {}, empty: [] }, unpublishedChanges };
  }
  if (record === undefined)
    throw new AppError(
      422,
      'page_record_required',
      'this page is filled from a record; pass record, the ID of the one this link is for',
    );
  const live = authorize ? await authorize(record) : record;
  const { id, ...shown } = await readShown(tx, caller.workspaceId, schema, version, live);
  return { id, everyone: false, shown, unpublishedChanges };
}

/**
 * The one open link for a page and record, made if there is none. The page is
 * locked by the caller, so two shares at once agree on one address.
 */
async function openOrCreate(
  scope: PagesScope,
  page: PageRow,
  { record, existing }: SharePageInput,
  authorize?: AuthorizeRecord,
) {
  const { tx, caller } = scope;
  const { id: live, everyone, ...rest } = await shownFor(scope, page, record, authorize);
  const records = live === null ? null : await mergedIds(scope, live);
  const open = (await openLinks(tx, [page.id], records)).get(page.id);
  if (open) return { id: open.id, ...rest };
  if (existing)
    throw new AppError(
      409,
      'page_link_closed',
      'no link is open here now; someone may have stopped it. Share without existing to make a new one',
    );
  if (everyone && live !== null)
    throw invalid(
      'this page is the same for everyone; leave record out, or give the page an object and publish it',
    );
  const [link] = await tx<{ id: string }[]>`
    insert into page_links (workspace_id, page_id, record_id, token, submit_ref, submit_key, created_by)
    values (${caller.workspaceId}, ${page.id}, ${live}, ${newToken()},
      ${newSubmitRef()}, ${randomBytes(32).toString('base64url')}, ${tx.json(caller.actor)})
    returning id`;
  if (!link) throw new Error('the link insert returned no row');
  return { id: link.id, ...rest };
}

/**
 * A link inside the caller's transaction, for an automation approved for this
 * page. It never publishes. `authorize` runs once the page is locked, so what
 * it settles still holds when the record is read.
 */
export async function issuePageLink(
  scope: PagesScope,
  pageId: string,
  input: SharePageInput,
  origin: string,
  authorize: AuthorizeRecord,
) {
  const page = await lockPage(scope.tx, pageId);
  const { id, shown } = await openOrCreate(scope, page, input, authorize);
  return { id, url: await address(scope, id, origin), ...shown };
}

/** A link an automation made earlier, with what it shows now. `authorize` settles its record again first. */
export async function sharedPageLink(
  scope: PagesScope,
  id: string,
  origin: string,
  authorize: AuthorizeRecord,
) {
  const [link] = await scope.tx<(PageState & { record_id: string | null })[]>`
    select l.record_id, p.id, p.version, p.published, p.revision
    from page_links l join pages p on p.id = l.page_id where l.id = ${id}`;
  if (!link) throw notFound('page link', { id });
  const { shown } = await shownFor(scope, link, link.record_id ?? undefined, authorize);
  return { id, url: await address(scope, id, origin), ...shown };
}

/**
 * The permanent address of a page, or of a page and a record. A page nobody has
 * published yet is published; newer changes to a published one stay private.
 */
export function sharePage(
  host: PagesHost,
  caller: Caller,
  id: string,
  input: SharePageInput,
): Promise<SharedPage> {
  return inPages(host, caller, 'write', async (scope) => {
    const { tx } = scope;
    const origin = requireOrigin(host);
    let page = await lockPage(tx, id);
    if (page.version === null && !input.existing) {
      await publishLocked(scope, page, await loadDraft(tx, id));
      page = await lockPage(tx, id);
    }
    const { id: linkId, shown, unpublishedChanges } = await openOrCreate(scope, page, input);
    return {
      ...(await loadLink(scope, linkId)),
      url: await address(scope, linkId, origin),
      ...shown,
      unpublishedChanges,
    };
  });
}

async function loadLink(scope: PagesScope, id: string): Promise<PageLink> {
  const { tx } = scope;
  const [row] = await tx<LinkRow[]>`
    select ${linkColumns(tx)} from page_links l join pages p on p.id = l.page_id
    where l.id = ${id} and p.deleted_at is null`;
  if (!row) throw notFound('page link', { id });
  return presentLink(row, (await pageRecords(scope, [row.record_id]))(row.record_id));
}

/**
 * A page's links, newest first. `query` keeps those of records whose name holds
 * it. Addresses are left out: sharing again returns one.
 */
export function listPageLinks(
  host: PagesHost,
  caller: Caller,
  pageId: string,
  options: { query?: string | undefined; cursor?: string | undefined; limit: number },
): Promise<PagesPage<PageLink>> {
  return inPages(host, caller, 'read', async (scope) => {
    const { tx, schema } = scope;
    const query = options.query?.trim() || undefined;
    const [page] = await tx`select 1 from pages where id = ${pageId} and deleted_at is null`;
    if (!page) throw notFound('page', { id: pageId });
    const filters = { list: 'links', pageId, query };
    const after = readCursor(options.cursor, filters);
    const rows = await tx<(LinkRow & { stamp: string })[]>`
      select ${linkColumns(tx)}, l.created_at::text as stamp
      from page_links l join pages p on p.id = l.page_id
      where l.page_id = ${pageId}
        ${
          query
            ? tx`and exists (select 1 from records made
                cross join lateral (${referenceRows(tx, schema, tx`array[coalesce(made.merged_into_id, made.id)]`)}) shown
                where made.id = l.record_id and shown.label ilike ${`%${likeLiteral(query)}%`})`
            : tx``
        }
        ${before(tx, 'l.created_at', 'l.id', after)}
      order by l.created_at desc, l.id desc limit ${options.limit + 1}`;
    const records = await pageRecords(
      scope,
      rows.map((row) => row.record_id),
    );
    return pageOf(rows, options.limit, filters, (row) => presentLink(row, records(row.record_id)));
  });
}

/**
 * Stops a link for good, with any other link that opens the same record: after a
 * merge each of the two records had its own. Sharing again makes a new address,
 * and stopping it again changes nothing.
 */
export function stopPageLink(host: PagesHost, caller: Caller, id: string): Promise<PageLink> {
  return inPages(host, caller, 'write', async (scope) => {
    const { tx } = scope;
    const [link] = await tx<{ page_id: string; record_id: string | null }[]>`
      select l.page_id, l.record_id from page_links l
      join pages p on p.id = l.page_id and p.deleted_at is null
      where l.id = ${id} and l.revoked_at is null`;
    if (link) {
      // A record deleted for good has no merges left to follow.
      const [kept] = await tx`select 1 from records where id = ${link.record_id}`;
      const records = link.record_id && kept ? await mergedIds(scope, link.record_id) : [];
      // Shares hold the page's lock, so none made meanwhile is missed.
      await lockPage(tx, link.page_id);
      await tx`update page_links set revoked_at = clock_timestamp(),
          revoked_by = ${tx.json(caller.actor)}
        where page_id = ${link.page_id} and revoked_at is null
          and (id = ${id} or record_id = any(${records}::uuid[]))`;
    }
    return loadLink(scope, id);
  });
}
