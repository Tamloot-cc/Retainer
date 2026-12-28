import { createHash } from 'node:crypto';
import { type Actor, PAGE_LIMITS, type PageAnswer } from '@retainer/shared';
import type { Sql } from '../db/client.js';
import type { StoredPageFile } from '../db/schema.js';
import { inWorkspace, jsonValue, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import type { FileStorage } from '../file-storage/contract.js';
import { getSchema } from '../schema/compiled.js';
import { answersDigest } from './answers.js';
import { renderDocument } from './document.js';
import { readShown, type StoredFields } from './fields.js';
import { findShownFile, openShownFile, type ShownFile } from './files.js';
import { type Handle, isToken, mintHandle, parseHandle, verifyHandle } from './tokens.js';

/** Who writes an answer set: the server. Never the visitor, the recipient or the publisher. */
const INTAKE: Actor = { type: 'system', id: 'pages-intake', name: 'Pages intake' };

/** One answer for every reason, so a link's state tells a stranger nothing. */
export const pageUnavailable = () =>
  new AppError(404, 'page_unavailable', 'This page is not available.');

async function workspaceOf(sql: Sql, capability: string): Promise<string> {
  const [row] = await sql<{ workspace: string | null }[]>`
    select retainer_page_workspace(${capability}) as workspace`;
  if (!row?.workspace) throw pageUnavailable();
  return row.workspace;
}

type LinkContent = StoredFields & { record_id: string | null };

/** What a link's record holds for its visitor now. A record that is gone closes the page. */
async function shownNow(
  tx: Tx,
  workspace: string,
  link: LinkContent,
): Promise<Record<string, unknown>> {
  if (link.object_id === null) return {};
  if (link.record_id === null) throw pageUnavailable();
  try {
    const schema = await getSchema(tx, workspace);
    return (await readShown(tx, workspace, schema, link, link.record_id)).data;
  } catch (error) {
    throw error instanceof AppError ? pageUnavailable() : error;
  }
}

/** Renders the published version with the link's record as it is now. Writes nothing. */
export async function openPage(sql: Sql, token: string): Promise<{ html: string; base: string }> {
  if (!isToken(token)) throw pageUnavailable();
  const workspace = await workspaceOf(sql, token);
  return inWorkspace(sql, workspace, async (tx) => {
    const [row] = await tx<
      (LinkContent & { html: string; version: number; submit_ref: string; submit_key: string })[]
    >`select v.html, v.version, v.object_id, v.fields, l.record_id, l.submit_ref, l.submit_key
      from page_links l
      join pages p on p.id = l.page_id and p.published and p.deleted_at is null
      join page_versions v on v.workspace_id = p.workspace_id and v.page_id = p.id
        and v.version = p.version
      where l.token = ${token} and l.revoked_at is null`;
    if (!row) throw pageUnavailable();
    const data = await shownNow(tx, workspace, row);
    const base = `/r/${mintHandle(row.submit_ref, row.submit_key, row.version)}/`;
    return { base, html: renderDocument(row.html, { base, data }) };
  });
}

/** The same render from a preview's snapshot, posting to a target that saves nothing. */
export async function openPreview(
  sql: Sql,
  token: string,
): Promise<{ html: string; base: string }> {
  if (!isToken(token)) throw pageUnavailable();
  const [row] = await inWorkspace(
    sql,
    await workspaceOf(sql, token),
    (tx) => tx<{ html: string; data: Record<string, unknown> }[]>`
      select html, data from page_previews
      where token = ${token} and expires_at > clock_timestamp()`,
  );
  if (!row) throw pageUnavailable();
  const base = `/preview/${token}/`;
  return { base, html: renderDocument(row.html, { base, data: row.data, preview: true }) };
}

async function serveFile(storage: FileStorage | undefined, file: ShownFile | undefined) {
  if (!file) throw pageUnavailable();
  return { type: file.type, body: await openShownFile({ storage }, file) };
}

/** A file beside the version this handle's visitor opened, while its link opens. */
export async function openPageFile(
  sql: Sql,
  storage: FileStorage | undefined,
  rawHandle: string,
  name: string,
) {
  const handle = parseHandle(rawHandle);
  if (!handle) throw pageUnavailable();
  const file = await inWorkspace(sql, await workspaceOf(sql, handle.ref), async (tx) => {
    const [row] = await tx<{ submit_key: string; files: StoredPageFile[] }[]>`
      select l.submit_key, v.files from page_links l
      join pages p on p.id = l.page_id and p.published and p.deleted_at is null
      join page_versions v on v.page_id = p.id and v.version = ${handle.version}
      where l.submit_ref = ${handle.ref} and l.revoked_at is null`;
    if (!row || !verifyHandle(handle, row.submit_key)) throw pageUnavailable();
    return findShownFile(tx, row.files, name);
  });
  return serveFile(storage, file);
}

/** A file beside a previewed page. */
export async function openPreviewFile(
  sql: Sql,
  storage: FileStorage | undefined,
  token: string,
  name: string,
) {
  if (!isToken(token)) throw pageUnavailable();
  const file = await inWorkspace(sql, await workspaceOf(sql, token), async (tx) => {
    const [row] = await tx<{ files: StoredPageFile[] }[]>`
      select files from page_previews where token = ${token} and expires_at > clock_timestamp()`;
    return row && findShownFile(tx, row.files, name);
  });
  return serveFile(storage, file);
}

/** Refuses a preview that is unknown, expired or gone. */
export async function requirePreview(sql: Sql, token: string): Promise<void> {
  if (!isToken(token)) throw pageUnavailable();
  const [row] = await inWorkspace(
    sql,
    await workspaceOf(sql, token),
    (tx) => tx`
      select 1 from page_previews where token = ${token} and expires_at > clock_timestamp()`,
  );
  if (!row) throw pageUnavailable();
}

/** Derived from the attempt and its answers, so a retry gets the same one and it names nothing. */
const receiptFor = (attempt: string, digest: string) =>
  createHash('sha256').update(`${attempt}.${digest}`).digest('base64url').slice(0, 22);

/**
 * Whether this handle's link accepts answers, checked under locks. The page
 * comes first, then the link. Pausing, deleting and revoking update those
 * rows, so each commits wholly before this answer or wholly after it. The link's
 * lock also takes its answers one at a time, which keeps its limit exact.
 */
async function admit(tx: Tx, handle: Handle) {
  const [link] = await tx<
    { id: string; page_id: string; record_id: string | null; submit_key: string }[]
  >`
    select id, page_id, record_id, submit_key from page_links where submit_ref = ${handle.ref}`;
  if (!link || !verifyHandle(handle, link.submit_key)) throw pageUnavailable();
  const [page] = await tx`
    select 1 from pages where id = ${link.page_id} and published and deleted_at is null for share`;
  if (!page) throw pageUnavailable();
  const [open] = await tx`
    select 1 from page_links where id = ${link.id} and revoked_at is null for no key update`;
  if (!open) throw pageUnavailable();
  return link;
}

/** Saves one answer set, once per attempt and content, and returns its receipt. */
export async function submitAnswers(
  sql: Sql,
  rawHandle: string,
  answers: PageAnswer[],
): Promise<string> {
  const handle = parseHandle(rawHandle);
  if (!handle) throw pageUnavailable();
  const workspace = await workspaceOf(sql, handle.ref);
  const digest = answersDigest(answers);
  await inWorkspace(sql, workspace, async (tx) => {
    const link = await admit(tx, handle);
    const [saved] = await tx<{ deleted_at: Date | null }[]>`
      select deleted_at from page_submissions
      where link_id = ${link.id} and attempt = ${handle.attempt} and digest = ${digest} for share`;
    // A deleted answer keeps its identity: a retry must not bring it back.
    if (saved?.deleted_at) throw pageUnavailable();
    // Before the limit, so a retry always learns that its answers were saved.
    if (saved) return;
    const [recent] = await tx<{ count: number }[]>`
      select count(*)::int as count from (
        select 1 from page_submissions where link_id = ${link.id}
          and received_at > clock_timestamp() - interval '1 minute'
        limit ${PAGE_LIMITS.submissionsPerLinkPerMinute}) r`;
    if ((recent?.count ?? 0) >= PAGE_LIMITS.submissionsPerLinkPerMinute)
      throw new AppError(429, 'rate_limited', 'Too many answers right now. Wait a minute.', {
        retryAfterSeconds: 60,
      });
    // The version this visitor opened, even if a newer one was published since.
    const [seen] = await tx<StoredFields[]>`
      select object_id, fields from page_versions
      where page_id = ${link.page_id} and version = ${handle.version}`;
    if (!seen) throw pageUnavailable();
    const data = await shownNow(tx, workspace, { ...seen, record_id: link.record_id });
    await tx`
      insert into page_submissions
        (workspace_id, page_id, version, link_id, attempt, digest, answers, data, received_by)
      values (${workspace}, ${link.page_id}, ${handle.version}, ${link.id}, ${handle.attempt},
        ${digest}, ${tx.json(jsonValue(answers))}, ${tx.json(jsonValue(data))}, ${tx.json(INTAKE)})`;
  });
  return receiptFor(handle.attempt, digest);
}
