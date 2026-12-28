import type { Actor } from '@retainer/shared';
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

export type Source = StoredFields & { title: string; html: string; revision: number };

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

export async function loadDraft(tx: Tx, id: string): Promise<Source> {
  const [row] = await tx<Source[]>`
    select title, html, object_id, fields, revision from pages where id = ${id}`;
  if (!row) throw notFound('page', { id });
  return row;
}

export async function loadVersion(tx: Tx, page: string, version: number): Promise<Source> {
  const [row] = await tx<Source[]>`
    select title, html, object_id, fields, revision from page_versions
    where page_id = ${page} and version = ${version}`;
  if (!row) throw notFound(`version ${version} of this page`, { id: page, version });
  return row;
}

export async function countLinks(tx: Tx, page: string): Promise<number> {
  const [row] = await tx<{ count: number }[]>`
    select count(*)::int as count from page_links where page_id = ${page} and revoked_at is null`;
  return row?.count ?? 0;
}

/** Makes one version live on every link. Returns what changes for links already sent. */
async function goLive(
  { tx }: PagesScope,
  page: PageRow,
  version: number,
  next: StoredFields,
): Promise<string[]> {
  const warnings: string[] = [];
  if (page.version !== null && page.version !== version) {
    const links = await countLinks(tx, page.id);
    const { object_id } = await loadVersion(tx, page.id, page.version);
    if (links && object_id !== next.object_id && next.object_id !== null)
      warnings.push(
        `This version is filled from another kind of record, so links made before it (${links}) no longer open. Share it again for each record.`,
      );
  }
  if (!page.published || page.version !== version)
    await tx`update pages set published = true, version = ${version} where id = ${page.id}`;
  return warnings;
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
export async function publishLocked(scope: PagesScope, page: PageRow): Promise<string[]> {
  const { tx, caller, schema } = scope;
  const draft = await loadDraft(tx, page.id);
  requireObject(scope, draft);
  const [made] = await tx<{ version: number }[]>`
    select version from page_versions
    where page_id = ${page.id} and revision = ${draft.revision} order by version desc limit 1`;
  let version = made?.version;
  if (version === undefined) {
    const [row] = await tx<{ version: number }[]>`
      insert into page_versions
        (workspace_id, page_id, version, title, html, object_id, fields, revision, published_by)
      select ${caller.workspaceId}, ${page.id},
        coalesce((select max(version) from page_versions where page_id = ${page.id}), 0) + 1,
        ${draft.title}, ${draft.html}, ${draft.object_id}, ${tx.json(jsonValue(draft.fields))},
        ${draft.revision}, ${tx.json(caller.actor)}
      returning version`;
    if (!row) throw new Error('the version insert returned no row');
    version = row.version;
  }
  return [...(await goLive(scope, page, version, draft)), ...fieldProblems(schema, draft)];
}

/** Makes an earlier version live again. The draft stays as it is. */
export async function useVersion(scope: PagesScope, page: PageRow, version: number) {
  const chosen = await loadVersion(scope.tx, page.id, version);
  requireObject(scope, chosen);
  return [...(await goLive(scope, page, version, chosen)), ...fieldProblems(scope.schema, chosen)];
}
