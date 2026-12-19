import type { Caller } from '../caller.js';
import { type CliIdentity, cliVia } from '../db/cli.js';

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
