import { createHash } from 'node:crypto';
import { type Actor, PAGE_LIMITS, type PageAnswer } from '@retainer/shared';
import type { Sql } from '../db/client.js';
import { inWorkspace, jsonValue, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { answersDigest } from './answers.js';
import { renderDocument } from './document.js';
import { openLink } from './pages.js';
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

/** Renders a link's pinned version for one attempt. Writes nothing. */
export async function openPage(sql: Sql, token: string): Promise<{ html: string; base: string }> {
  if (!isToken(token)) throw pageUnavailable();
  const row = await inWorkspace(sql, await workspaceOf(sql, token), async (tx) => {
    const [found] = await tx<
      { html: string; data: Record<string, unknown>; submit_ref: string; submit_key: string }[]
    >`select v.html, l.data, l.submit_ref, l.submit_key
      from page_links l
      join pages p on p.id = l.page_id and p.published and p.deleted_at is null
      join page_versions v on v.workspace_id = l.workspace_id and v.page_id = l.page_id
        and v.version = l.version
      where l.token = ${token} and ${openLink(tx, 'l')}`;
    return found;
  });
  if (!row) throw pageUnavailable();
  const base = `/r/${mintHandle(row.submit_ref, row.submit_key)}/`;
  return { base, html: renderDocument(row.html, { base, data: row.data }) };
}

/** The same render from a preview's snapshot, posting to a target that saves nothing. */
export async function openPreview(
  sql: Sql,
  token: string,
): Promise<{ html: string; base: string }> {
  const row = await livePreview(sql, token);
  const base = `/preview/${token}/`;
  return { base, html: renderDocument(row.html, { base, data: row.data, preview: true }) };
}

async function livePreview(sql: Sql, token: string) {
  if (!isToken(token)) throw pageUnavailable();
  const [row] = await inWorkspace(
    sql,
    await workspaceOf(sql, token),
    (tx) => tx<{ html: string; data: Record<string, unknown> }[]>`
      select html, data from page_previews
      where token = ${token} and expires_at > clock_timestamp()`,
  );
  if (!row) throw pageUnavailable();
  return row;
}

export async function requirePreview(sql: Sql, token: string): Promise<void> {
  await livePreview(sql, token);
}

/** Derived from the attempt and its answers, so a retry gets the same one and it names nothing. */
export const receiptFor = (attempt: string, digest: string) =>
  createHash('sha256').update(`${attempt}.${digest}`).digest('base64url').slice(0, 22);

/**
 * Whether this handle's link accepts answers, checked under locks. The page
 * comes first, then the link. Pausing, deleting and revoking update those
 * rows, so each commits wholly before this answer or wholly after it.
 */
async function admit(tx: Tx, handle: Handle) {
  const [link] = await tx<{ id: string; page_id: string; version: number; submit_key: string }[]>`
    select id, page_id, version, submit_key from page_links where submit_ref = ${handle.ref}`;
  if (!link || !verifyHandle(handle, link.submit_key)) throw pageUnavailable();
  const [page] = await tx`
    select 1 from pages where id = ${link.page_id} and published and deleted_at is null for share`;
  if (!page) throw pageUnavailable();
  await tx`select 1 from page_links where id = ${link.id} for share`;
  // Read again now that nothing can change it: a wait for the lock takes time.
  const [open] = await tx`
    select 1 from page_links l where l.id = ${link.id} and ${openLink(tx, 'l')}`;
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
    const saved = async () => {
      const [row] = await tx<{ deleted_at: Date | null }[]>`
        select deleted_at from page_submissions
        where link_id = ${link.id} and attempt = ${handle.attempt} and digest = ${digest} for share`;
      // A deleted answer keeps its identity: a retry must not bring it back.
      if (row?.deleted_at) throw pageUnavailable();
      return !!row;
    };
    // Before the limit, so a retry always learns that its answers were saved.
    if (await saved()) return;
    const [recent] = await tx<{ count: number }[]>`
      select count(*)::int as count from (
        select 1 from page_submissions where link_id = ${link.id}
          and received_at > clock_timestamp() - interval '1 minute'
        limit ${PAGE_LIMITS.submissionsPerLinkPerMinute}) r`;
    if ((recent?.count ?? 0) >= PAGE_LIMITS.submissionsPerLinkPerMinute)
      throw new AppError(429, 'rate_limited', 'Too many answers right now. Wait a minute.', {
        retryAfterSeconds: 60,
      });
    const [inserted] = await tx`
      insert into page_submissions
        (workspace_id, page_id, version, link_id, attempt, digest, answers, received_by)
      values (${workspace}, ${link.page_id}, ${link.version}, ${link.id}, ${handle.attempt},
        ${digest}, ${tx.json(jsonValue(answers))}, ${tx.json(INTAKE)})
      on conflict (link_id, attempt, digest) do nothing returning id`;
    // The same answers committed while this waited: the same receipt.
    if (!inserted && !(await saved())) throw new Error('a page submission was not saved');
  });
  return receiptFor(handle.attempt, digest);
}
