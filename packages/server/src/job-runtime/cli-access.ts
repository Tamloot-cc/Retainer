import type { Caller } from '../caller.js';
import { type CliIdentity, cliVia, currentCliRole } from '../db/cli.js';
import type { Tx } from '../db/tx.js';

export function jobCliIdentity(caller: Caller): CliIdentity | undefined {
  const cli = caller.cli;
  const check = caller.person?.check;
  if (
    !cli ||
    caller.staff ||
    caller.agent ||
    caller.apiKey ||
    caller.run ||
    caller.installation ||
    caller.recorder ||
    check?.kind !== 'cli' ||
    check.loginId !== cli.loginId ||
    check.userId !== cli.userId ||
    caller.person?.id !== cli.userId
  )
    return;
  return cli;
}

/** Direct mutations require the first-party decision route's credential-derived actor. */
export function isJobCliDecision(caller: Caller, cli: CliIdentity) {
  return (
    caller.userId === cli.userId &&
    caller.actor.type === 'user' &&
    caller.actor.id === cli.userId &&
    caller.actor.via === cliVia(cli)
  );
}

/** Projects controls on an owned Job without granting any browser-only actions. */
export async function hasJobCliWriteAccess(tx: Tx, caller: Caller) {
  const cli = jobCliIdentity(caller);
  const role = cli && (await currentCliRole(tx, caller.workspaceId, cli));
  return role === 'editor' || role === 'admin';
}
