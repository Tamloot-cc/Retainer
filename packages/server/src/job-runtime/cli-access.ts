import type { Caller } from '../caller.js';
import { CLI_VIA, type CliIdentity } from '../db/cli.js';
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
    caller.routine ||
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
    caller.actor.via === CLI_VIA
  );
}

/** Projects controls on an owned Job without granting any browser-only actions. */
export async function hasJobCliElevation(tx: Tx, caller: Caller) {
  const cli = jobCliIdentity(caller);
  if (!cli) return false;
  const [row] = await tx<{ allowed: boolean }[]>`
    select retainer_cli_elevation(${cli.userId}::uuid, ${cli.loginId}::uuid, null::uuid, 'editor') as allowed`;
  return row?.allowed === true;
}
