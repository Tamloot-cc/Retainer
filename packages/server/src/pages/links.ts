import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  Actor,
  CreatePageLinkInput,
  PageLink,
  PageLinkDetail,
  PageLinkStatus,
  PagesPage,
} from '@retainer/shared';
import type { Caller } from '../caller.js';
import type { StoredPageParameter } from '../db/schema.js';
import { jsonValue, type Tx } from '../db/tx.js';
import { AppError, invalid, notFound } from '../errors.js';
import { pageAddress } from '../page-address.js';
import {
  inPages,
  type PagesHost,
  type PagesScope,
  requireOrigin,
  requirePublisher,
} from './access.js';
import { before, pageOf, readCursor } from './cursor.js';
import { lockPage, once, type PageRow } from './pages.js';
import { namedRecords, personalize } from './parameters.js';
import { type LinkRecords, linkRecords } from './records.js';
import { newSubmitRef, newToken } from './tokens.js';

type LinkRow = {
  id: string;
  page_id: string;
  page_title: string;
  published: boolean;
  version: number;
  label: string | null;
  expires_at: Date | null;
  expired: boolean;
  created_by: Actor;
  created_at: Date;
  revoked_at: Date | null;
  revoked_by: Actor | null;
};

/** Never the token: only `getPageLink` and `createPageLink` read it. */
const linkColumns = (tx: Tx) => tx`
  l.id, l.page_id, p.title as page_title, p.published, l.version, l.label, l.expires_at,
  l.expires_at is not null and l.expires_at <= clock_timestamp() as expired,
  l.created_by, l.created_at, l.revoked_at, l.revoked_by`;

const statusOf = (row: LinkRow): PageLinkStatus =>
  row.revoked_at ? 'revoked' : row.expired ? 'expired' : row.published ? 'active' : 'paused';

function present(row: LinkRow, { recipient, context }: LinkRecords): PageLink {
  return {
    id: row.id,
    page: { id: row.page_id, title: row.page_title },
    version: row.version,
    mode: recipient ? 'personalized' : 'public',
    status: statusOf(row),
    label: row.label,
    recipient,
    context,
    expiresAt: row.expires_at?.toISOString() ?? null,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
    revokedAt: row.revoked_at?.toISOString() ?? null,
    revokedBy: row.revoked_by,
  };
}

async function loadLink(
  scope: PagesScope,
  id: string,
  /** Set to include the visitor's address. */
  origin?: string,
): Promise<PageLinkDetail> {
  const { tx } = scope;
  const [row] = await tx<(LinkRow & { data: Record<string, unknown>; token: string })[]>`
    select ${linkColumns(tx)}, l.data, l.token
    from page_links l join pages p on p.id = l.page_id
    where l.id = ${id} and p.deleted_at is null`;
  if (!row) throw notFound('page link', { id });
  const link = present(row, (await linkRecords(scope, [id]))(id));
  const opens = link.status === 'active' || link.status === 'paused';
  return {
    ...link,
    data: row.data,
    ...(origin && opens ? { url: pageAddress(origin, row.token) } : {}),
  };
}

const ISSUE = 'issue a page link';

type Issue = Pick<CreatePageLinkInput, 'inputs' | 'recipient' | 'context'> &
  Partial<Pick<CreatePageLinkInput, 'reviewed' | 'expiresAt' | 'label'>>;

function requirePublished(page: PageRow): number {
  if (page.published && page.version !== null) return page.version;
  throw new AppError(409, 'page_not_published', 'publish this page before creating a link to it', {
    revision: page.revision,
  });
}

/**
 * Decides whether an automation may use the records a link is about, and throws
 * if it may not. It runs before anything is read from them, so a refusal says
 * nothing about them. It returns the live record each ID stands for, because a
 * merged one may be out of reach once the automation's limits apply.
 */
export type AuthorizeRecords = (
  records: readonly { id: string; isRecipient: boolean }[],
) => Promise<ReadonlyMap<string, string>>;

/** Adds a link to a locked page's published version. The caller has settled who may issue it. */
async function insertLink(
  scope: PagesScope,
  pageId: string,
  pageVersion: number,
  input: Issue,
  issuer: Actor,
  authorize?: AuthorizeRecords,
): Promise<string> {
  const { tx, caller } = scope;
  const [version] = await tx<{ parameters: StoredPageParameter[] }[]>`
    select parameters from page_versions
    where page_id = ${pageId} and version = ${pageVersion}`;
  if (!version) throw new Error('the published version is missing');
  const authorized = await authorize?.(namedRecords(version.parameters, input));
  const { data, records } = await personalize(scope, version.parameters, input, authorized);
  // The records may have changed since the creator looked at what they give.
  if (input.reviewed && !isDeepStrictEqual(jsonValue(input.reviewed), jsonValue(data)))
    throw new AppError(
      409,
      'page_data_changed',
      'the records changed since this link was reviewed. Preview it again, then retry with the new data',
    );
  const [link] = await tx<{ id: string }[]>`
    insert into page_links (workspace_id, page_id, version, token, submit_ref, submit_key,
      label, data, expires_at, created_by)
    values (${caller.workspaceId}, ${pageId}, ${pageVersion}, ${newToken()},
      ${newSubmitRef()}, ${randomBytes(32).toString('base64url')}, ${input.label ?? null},
      ${tx.json(jsonValue(data))}, ${input.expiresAt ?? null}, ${tx.json(issuer)})
    returning id`;
  if (!link) throw new Error('the link insert returned no row');
  if (records.length)
    await tx`insert into page_link_records ${tx(
      records.map((record, position) => ({
        workspace_id: caller.workspaceId,
        link_id: link.id,
        position,
        record_id: record.id,
        parameter: record.parameter ?? null,
        is_recipient: record.isRecipient,
      })),
    )}`;
  return link.id;
}

/** A link with its address. Refused once it can no longer open. */
async function openLink(scope: PagesScope, id: string, origin: string) {
  const { url, data } = await loadLink(scope, id, origin);
  if (!url)
    throw new AppError(
      409,
      'page_link_closed',
      'this link was revoked or has expired. Make another one with a new item',
    );
  return { id, url, data };
}

/**
 * Issues a link inside the caller's transaction, for an automation approved for
 * this page. It uses the version published now, and `authorize` runs once the
 * page is locked, so what it settles still holds when the records are read.
 */
export async function issuePageLink(
  scope: PagesScope,
  pageId: string,
  input: Pick<CreatePageLinkInput, 'inputs' | 'recipient' | 'context'>,
  origin: string,
  authorize: AuthorizeRecords,
) {
  const version = requirePublished(await lockPage(scope.tx, pageId));
  const { actor } = scope.caller;
  const id = await insertLink(scope, pageId, version, input, actor, authorize);
  return openLink(scope, id, origin);
}

/** A link an automation made earlier. `authorize` settles its records again first. */
export async function sharedPageLink(
  scope: PagesScope,
  id: string,
  origin: string,
  authorize: AuthorizeRecords,
) {
  await authorize(
    await scope.tx<{ id: string; isRecipient: boolean }[]>`
      select record_id as id, is_recipient as "isRecipient" from page_link_records
      where link_id = ${id} order by position`,
  );
  return openLink(scope, id, origin);
}

/** Issues a link to the current version. With the same key, a retry returns the same link. */
export function createPageLink(
  host: PagesHost,
  caller: Caller,
  pageId: string,
  input: CreatePageLinkInput,
  key?: string,
): Promise<PageLinkDetail> {
  return inPages(host, caller, 'write', async (scope) => {
    const { tx } = scope;
    const origin = requireOrigin(host);
    const id = await once(scope, 'create_page_link', key, { pageId, ...input }, async () => {
      const page = await lockPage(tx, pageId);
      const issuer = await requirePublisher(scope, ISSUE);
      requirePublished(page);
      if (page.version !== input.version)
        throw new AppError(
          409,
          'page_version_superseded',
          `new links use version ${page.version}, not ${input.version}. Review it, then retry with version ${page.version}`,
          { version: page.version },
        );
      if (input.expiresAt !== undefined && Date.parse(input.expiresAt) <= Date.now())
        throw invalid('expiresAt must be in the future');
      return insertLink(scope, pageId, input.version, input, issuer);
    });
    // A replay issues nothing, but still hands over the address.
    await requirePublisher(scope, ISSUE);
    return loadLink(scope, id, origin);
  });
}

export function listPageLinks(
  host: PagesHost,
  caller: Caller,
  pageId: string,
  options: { cursor?: string | undefined; limit: number },
): Promise<PagesPage<PageLink>> {
  return inPages(host, caller, 'read', async (scope) => {
    const { tx } = scope;
    const [page] = await tx`select 1 from pages where id = ${pageId} and deleted_at is null`;
    if (!page) throw notFound('page', { id: pageId });
    const filters = { list: 'links', pageId };
    const after = readCursor(options.cursor, filters);
    const rows = await tx<(LinkRow & { stamp: string })[]>`
      select ${linkColumns(tx)}, l.created_at::text as stamp
      from page_links l join pages p on p.id = l.page_id
      where l.page_id = ${pageId}
        ${before(tx, 'l.created_at', 'l.id', after)}
      order by l.created_at desc, l.id desc limit ${options.limit + 1}`;
    const records = await linkRecords(
      scope,
      rows.map((row) => row.id),
    );
    return pageOf(rows, options.limit, filters, (row) => present(row, records(row.id)));
  });
}

/** One link and what its visitor sees. `reveal` adds its address, for a person or their trusted agent. */
export function getPageLink(
  host: PagesHost,
  caller: Caller,
  id: string,
  options: { reveal?: boolean } = {},
): Promise<PageLinkDetail> {
  return inPages(host, caller, options.reveal ? 'write' : 'read', async (scope) => {
    if (!options.reveal) return loadLink(scope, id);
    const origin = requireOrigin(host);
    await requirePublisher(scope, "reveal a page link's address");
    return loadLink(scope, id, origin);
  });
}

/** Retires a link for good. Revoking it again changes nothing. */
export function revokePageLink(
  host: PagesHost,
  caller: Caller,
  id: string,
): Promise<PageLinkDetail> {
  return inPages(host, caller, 'write', async (scope) => {
    await scope.tx`update page_links l set revoked_at = clock_timestamp(),
        revoked_by = ${scope.tx.json(caller.actor)}
      from pages p
      where l.id = ${id} and l.revoked_at is null and p.id = l.page_id and p.deleted_at is null`;
    return loadLink(scope, id);
  });
}
