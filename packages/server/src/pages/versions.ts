import type { Actor } from '@retainer/shared';
import type { StoredPageFile } from '../db/schema.js';
import { jsonValue, type Tx } from '../db/tx.js';
import { AppError, notFound } from '../errors.js';
import type { PagesScope } from './access.js';
import { fieldProblems, objectGone, type StoredFields } from './fields.js';

/** A page without its source, which can be half a megabyte. */
export type PageRow = {
  id: string;
  title: string;
  revision: number;
  version: number | null;
  published: boolean;
  object_id: string | null;
  previewed_record_id: string | null;
  created_by: Actor;
  updated_by: Actor;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
  deleted_by: Actor | null;
};

export type Source = StoredFields & {
  title: string;
  html: string;
  files: StoredPageFile[];
  revision: number;
};

/**
 * Locks a page for a change. Everything that closes a page updates this row,
 * and intake holds it shared, so an answer commits wholly before or after.
 */
export async function lockPage(
  tx: Tx,
  id: string,
  options: { deleted?: boolean } = {},
): Promise<PageRow> {
  const [row] = await tx<PageRow[]>`
    select id, title, revision, version, published, object_id, previewed_record_id, created_by,
      updated_by, created_at, updated_at, deleted_at, deleted_by
    from pages where id = ${id} for no key update`;
  if (!row || (row.deleted_at && !options.deleted)) throw notFound('page', { id });
  return row;
}

/** What a chat beside a page is told about it, or undefined once it is deleted. */
export async function chatPage(tx: Tx, id: string) {
  const [row] = await tx<{ title: string; revision: number }[]>`
    select title, revision from pages where id = ${id} and deleted_at is null`;
  return row;
}

export async function loadDraft(tx: Tx, id: string): Promise<Source> {
  const [row] = await tx<Source[]>`
    select title, html, files, object_id, fields, revision from pages where id = ${id}`;
  if (!row) throw notFound('page', { id });
  return row;
}

export async function loadVersion(tx: Tx, page: string, version: number): Promise<Source> {
  const [row] = await tx<Source[]>`
    select title, html, files, object_id, fields, revision from page_versions
    where page_id = ${page} and version = ${version}`;
  if (!row) throw notFound(`version ${version} of this page`, { id: page, version });
  return row;
}

export async function countLinks(tx: Tx, page: string): Promise<number> {
  const [row] = await tx<{ count: number }[]>`
    select count(*)::int as count from page_links where page_id = ${page} and revoked_at is null`;
  return row?.count ?? 0;
}

/** The live version of a link's page, `p`, when it takes records of the link's type, or none. */
const fits = (tx: Tx, record = tx``) => tx`exists (
  select 1 from page_versions v where v.workspace_id = p.workspace_id and v.page_id = p.id
    and v.version = p.version and (v.object_id is null or exists (
      select 1 from records made join records r on r.id = coalesce(made.merged_into_id, made.id)
      join object_types o on o.id = r.object_type_id
      where made.id = l.record_id and o.universal_id = v.object_id ${record})))`;

/** Whether a link, `l`, opens now: its page, `p`, is published and its record is live and fits. */
export const linkOpens = (tx: Tx) =>
  tx`(p.published and ${fits(tx, tx`and r.deleted_at is null and r.private_to_user is null`)})`;

/** A page's links that nobody stopped: those that open, and those made for another kind of record. */
export async function countOpening(tx: Tx, page: string) {
  const [row] = await tx<{ open: number; misfit: number }[]>`
    select count(*) filter (where ${linkOpens(tx)})::int as open,
      count(*) filter (where not ${fits(tx)})::int as misfit
    from page_links l join pages p on p.id = l.page_id
    where l.page_id = ${page} and l.revoked_at is null`;
  return row ?? { open: 0, misfit: 0 };
}

/** Makes one version live on every link. Returns what changes for links already sent. */
async function goLive({ tx }: PagesScope, page: PageRow, version: number): Promise<string[]> {
  if (!page.published || page.version !== version)
    await tx`update pages set published = true, version = ${version} where id = ${page.id}`;
  const { misfit } = await countOpening(tx, page.id);
  return misfit
    ? [
        `This version is filled from another kind of record, so links made for the old kind (${misfit}) do not open. Share it again for each record.`,
      ]
    : [];
}

function requireObject({ schema }: PagesScope, stored: StoredFields) {
  if (objectGone(schema, stored))
    throw new AppError(
      422,
      'invalid_page_fields',
      'the object behind this page was removed. Save the page with another object, or with object null',
    );
}

/**
 * Makes a locked page's draft live on every link. A revision that is already a
 * version is used again instead of copied, so a retry is safe.
 */
export async function publishLocked(
  scope: PagesScope,
  page: PageRow,
  draft: Source,
): Promise<string[]> {
  const { tx, caller } = scope;
  requireObject(scope, draft);
  const [made] = await tx<{ version: number }[]>`
    select version from page_versions
    where page_id = ${page.id} and revision = ${draft.revision} order by version desc limit 1`;
  let version = made?.version;
  if (version === undefined) {
    const [row] = await tx<{ version: number }[]>`
      insert into page_versions
        (workspace_id, page_id, version, title, html, files, object_id, fields, revision, published_by)
      select ${caller.workspaceId}, ${page.id},
        coalesce((select max(version) from page_versions where page_id = ${page.id}), 0) + 1,
        ${draft.title}, ${draft.html}, ${tx.json(draft.files)}, ${draft.object_id}, ${tx.json(jsonValue(draft.fields))},
        ${draft.revision}, ${tx.json(caller.actor)}
      returning version`;
    if (!row) throw new Error('the version insert returned no row');
    version = row.version;
  }
  return goLive(scope, page, version);
}

/** Makes an earlier version live again. The draft stays as it is. */
export async function useVersion(scope: PagesScope, page: PageRow, version: number) {
  const chosen = await loadVersion(scope.tx, page.id, version);
  requireObject(scope, chosen);
  return [...fieldProblems(scope.schema, chosen), ...(await goLive(scope, page, version))];
}
