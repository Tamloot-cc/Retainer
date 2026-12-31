import { WORKSPACE_ROLE_SCOPES } from '@retainer/shared';
import type { Caller } from './caller.js';
import { cliVia } from './db/cli.js';
import type { Tx } from './db/tx.js';
import { AppError } from './errors.js';

/**
 * "Can act for me" (docs/specs/agent-trust.md 5, 11). A person trusts one
 * connection once; it then makes the decisions they ask for, recorded as
 * theirs, through the agent. Everything here fails closed: a caller that is
 * not one of the connections below is never trusted.
 */
export type TrustConnection =
  | { kind: 'oauth'; userId: string; clientId: string }
  | { kind: 'cli'; userId: string; loginId: string }
  | { kind: 'whatsapp'; userId: string; linkId: string }
  | { kind: 'chat'; userId: string };

/** The connection a caller's trust would come from. Jobs, tasks, voice agents, extensions and keys have none. */
export function trustConnection(caller: Caller): TrustConnection | undefined {
  const { person } = caller;
  if (
    !person ||
    caller.run ||
    caller.installation ||
    caller.staff ||
    caller.apiKey ||
    caller.recorder ||
    caller.agent?.task
  )
    return undefined;
  const { check } = person;
  switch (check.kind) {
    case 'oauth':
      return { kind: 'oauth', userId: person.id, clientId: check.client };
    case 'cli':
      return { kind: 'cli', userId: check.userId, loginId: check.loginId };
    case 'agent':
      if (!caller.agent || !check.surface) return undefined;
      return check.surface === 'chat'
        ? { kind: 'chat', userId: check.userId }
        : { kind: 'whatsapp', userId: check.userId, linkId: check.surface.whatsapp };
    default:
      return undefined;
  }
}

export type Trust = { userId: string; name: string; role: 'admin' | 'editor'; via: string };

const reference = (connection: TrustConnection) => {
  switch (connection.kind) {
    case 'oauth':
      return connection.clientId;
    case 'cli':
      return connection.loginId;
    case 'whatsapp':
      return connection.linkId;
    case 'chat':
      return null;
  }
};

const VIA = {
  oauth: 'a connected app',
  cli: 'Retainer CLI',
  whatsapp: 'Retainer agent on WhatsApp',
  chat: 'Retainer agent',
} as const;

/**
 * Whether the connection is trusted now, and its person's current role. It
 * locks the switch until the transaction ends: call it after the action's own
 * locks, in the transaction that acts.
 */
export async function readTrust(tx: Tx, connection: TrustConnection): Promise<Trust | undefined> {
  const [row] = await tx<
    { user_name: string; client_name: string | null; role: 'admin' | 'editor' }[]
  >`select user_name, client_name, role
    from retainer_agent_trust(${connection.kind}, ${connection.userId}::uuid, ${reference(connection)})`;
  return (
    row && {
      userId: connection.userId,
      name: row.user_name,
      role: row.role,
      via: row.client_name ?? VIA[connection.kind],
    }
  );
}

/**
 * The caller as its person, when they trust the connection and their role
 * allows it. The result is good for this transaction only.
 */
export async function actForPerson(
  tx: Tx,
  caller: Caller,
  required: 'admin' | 'editor' = 'editor',
): Promise<Caller | undefined> {
  const connection = trustConnection(caller);
  const trust = connection && (await readTrust(tx, connection));
  if (!trust || (required === 'admin' && trust.role !== 'admin')) return undefined;
  return trustedCaller(caller, trust);
}

/**
 * The caller to decide as: a person who already acts themselves, or this
 * agent's person when they trust it. Anyone else is told where to decide.
 */
export async function decideAs(
  tx: Tx,
  caller: Caller,
  required: 'admin' | 'editor',
  decision: string,
): Promise<Caller> {
  // A caller that can never be trusted keeps the refusal of the action itself.
  if (caller.actor.type === 'user' || !trustConnection(caller)) return caller;
  const person = await actForPerson(tx, caller, required);
  if (person) return person;
  throw trustRequired(required, decision);
}

export const trustRequired = (
  required: 'admin' | 'editor',
  decision: string,
  /** Where the person does it themselves, or turns the trust on. */
  { url, settings }: { url?: string | undefined; settings?: string | undefined } = {},
) =>
  new AppError(
    403,
    'trust_required',
    `Only a workspace ${required === 'admin' ? 'Admin' : 'Editor or Admin'} can ${decision}. ` +
      `Ask your person to do it ${url ? `at ${url}` : 'in Retainer'}, or to turn on Can act for me for this connection in ${settings ? `Settings, Connections: ${settings}` : 'Settings, Connections.'}`,
    { required, ...(url && { url }), ...(settings && { settings }) },
  );

export function trustedCaller(caller: Caller, trust: Trust): Caller {
  const cli = caller.cli ?? caller.agent?.cli;
  return {
    ...caller,
    actor: {
      type: 'user',
      id: trust.userId,
      name: trust.name,
      via: cli?.windowId ? cliVia(cli) : trust.via,
    },
    userId: trust.userId,
    scopes: WORKSPACE_ROLE_SCOPES[trust.role],
    trusted: true,
  };
}

/** The only reasons an action still needs the person themselves (agent-trust spec 4). */
export const PERSON_REASONS = {
  access_outlives_agent: 'It gives access that outlives this agent.',
  workspace_control: 'It changes who controls the workspace.',
  another_account: 'It uses another member’s account, so that member decides.',
  outside_connection: 'It connects Retainer to an outside service.',
  permanent_deletion: 'It deletes something permanently.',
} as const;
export type PersonReason = keyof typeof PERSON_REASONS;

/** Refuses with where the person decides. A new gate must name one of the reasons above. */
export function personRequired(
  reason: PersonReason,
  where: { decides?: string; url?: string } = {},
): AppError {
  const { decides = 'your person', url } = where;
  return new AppError(
    403,
    'person_required',
    `${PERSON_REASONS[reason]} ${decides === 'your person' ? 'Your person' : decides} must do it${url ? `: ${url}` : ' in Retainer'}.`,
    { reason, decides, ...(url ? { url } : {}) },
  );
}

/** Only the signed-in person passes: trust never covers these actions. */
export function requirePerson(
  caller: Caller,
  reason: PersonReason,
  where?: { decides?: string; url?: string },
): void {
  if (
    caller.actor.type !== 'user' ||
    caller.trusted ||
    caller.agent ||
    (caller.connectedBy && !caller.cli)
  )
    throw personRequired(reason, where);
}
