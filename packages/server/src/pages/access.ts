import type { Actor } from '@retainer/shared';
import type { Caller } from '../caller.js';
import { recheckCliDataWrite } from '../db/cli.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError, forbidden } from '../errors.js';
import { admitCaller } from '../extension-runtime/admission.js';
import { type CompiledSchema, getSchema } from '../schema/compiled.js';
import { decideAs, trustRequired } from '../trust.js';

/** What the management operations need from the server they run in. */
export type PagesHost = {
  /** A pool connected as the runtime role, so RLS applies to every query. */
  sql: Sql;
  /** RETAINER_PAGES_ORIGIN. Unset, nothing is previewed, published or issued. */
  origin?: string | undefined;
};

export type PagesScope = { tx: Tx; caller: Caller; schema: CompiledSchema };

/**
 * One workspace transaction for a page operation, holding the schema lock so
 * names resolve against one schema. It never sets the person: personal memory
 * must not reach a page. Extensions have no page access. A job has none here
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

/**
 * Who opens a page to the public: a person, or the person whose trusted agent
 * asked (pages spec §9). An agent nobody trusted, or with nobody behind it, is
 * refused. Call it after the page's own locks, in the transaction that acts.
 */
export async function requirePublisher(
  { tx, caller }: PagesScope,
  decision: string,
): Promise<Actor> {
  const { actor } = await decideAs(tx, caller, 'editor', decision);
  if (actor.type !== 'user') throw trustRequired('editor', decision);
  return actor;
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
