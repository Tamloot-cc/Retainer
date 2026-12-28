import type { Caller } from '../caller.js';
import { recheckCliDataWrite } from '../db/cli.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError, forbidden } from '../errors.js';
import { admitCaller } from '../extension-runtime/admission.js';
import type { FileStorage } from '../file-storage/contract.js';
import { type CompiledSchema, getSchema } from '../schema/compiled.js';

/** What the management operations need from the server they run in. */
export type PagesHost = {
  /** A pool connected as the runtime role, so RLS applies to every query. */
  sql: Sql;
  /** RETAINER_PAGES_ORIGIN. Unset, nothing is previewed, published or issued. */
  origin?: string | undefined;
  /** The Retainer app's origin, for the address where a person sees a page. */
  appOrigin?: string | undefined;
  /** Where files beside a page are kept. Without it, a page has none. */
  storage?: FileStorage | undefined;
};

export type PagesScope = { tx: Tx; caller: Caller; schema: CompiledSchema };

/**
 * One workspace transaction for a page operation, holding the schema lock so
 * names resolve against one schema. It never sets the person: personal memory
 * must not reach a page. Whoever may write here may also publish and share:
 * nothing waits for a person (docs/specs/pages-agent-first.md §2). Extensions have no page access. A job has none here
 * either: it only issues links to the pages its plan names (`issuePageLink`).
 */
export async function inPages<T>(
  host: PagesHost,
  caller: Caller,
  mode: 'read' | 'write',
  fn: (scope: PagesScope) => Promise<T>,
): Promise<T> {
  if (caller.run || caller.installation)
    throw forbidden('extensions cannot use pages; ask a person or their agent');
  if (!caller.scopes.includes(mode) && !caller.scopes.includes('admin'))
    throw forbidden(`this needs the "${mode}" scope`);
  return inWorkspace(host.sql, caller.workspaceId, async (tx) => {
    await lockSchemaShared(tx, caller.workspaceId);
    await admitCaller(tx, caller, mode === 'write');
    const result = await fn({ tx, caller, schema: await getSchema(tx, caller.workspaceId) });
    // A downgrade or a revoked login while a write waited rolls it back.
    if (mode === 'write' && caller.actor.type === 'agent')
      await recheckCliDataWrite(tx, caller.workspaceId, caller.cli ?? caller.agent?.cli);
    return result;
  });
}

export function requireOrigin(host: PagesHost): string {
  if (host.origin) return host.origin;
  throw new AppError(
    422,
    'pages_not_configured',
    'Pages need an address of their own before anything can be previewed, published or shared. ' +
      'Ask the operator to set RETAINER_PAGES_ORIGIN to a separate origin, such as ' +
      'https://pages.example.com, and route it to this server. Drafts and saved answers still work',
  );
}

/** Where a person sees a page and decides about it. */
export async function pageScreen(tx: Tx, host: PagesHost, id: string) {
  if (!host.appOrigin) return {};
  const [workspace] = await tx<{ slug: string }[]>`
    select slug from workspaces where id = nullif(current_setting('app.workspace_id', true), '')::uuid`;
  if (!workspace) return {};
  return {
    openInRetainer: `${host.appOrigin}/app/w/${encodeURIComponent(workspace.slug)}/pages/${id}`,
  };
}
