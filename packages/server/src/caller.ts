import { createHash } from 'node:crypto';
import { type Actor, sameActor, type WorkspaceRole } from '@retainer/shared';
import type { CliIdentity } from './db/cli.js';
import type { StaffBinding } from './db/platform-admin.js';
import type { RecorderIdentity } from './db/recorder.js';
import type { ApiKeyScope } from './db/schema.js';
import type { Tx } from './db/tx.js';
import type { CompiledObject, CompiledSchema } from './schema/compiled.js';
import type { FieldState } from './schema/types.js';

/** A stable actor ID for one OAuth app acting for one person. */
export function oauthActorId(clientId: string, userId: string): string {
  const client = createHash('sha256').update(clientId).digest('hex').slice(0, 12);
  return `oauth-${client}-${userId}`;
}

export function isOAuthActorFor(actor: Actor, userId: string): boolean {
  if (actor.type !== 'agent') return false;
  const match = /^oauth-[a-f0-9]{12}-(.+)$/.exec(actor.id);
  return match?.[1] === userId;
}

/**
 * Who is making a request: taken from the credential (an API key, or in
 * accounts mode a person's session or an app's OAuth token), never from the
 * payload.
 */
export type Caller = {
  workspaceId: string;
  actor: Actor;
  /** In key mode, the key actor whose private views this chat can read. */
  viewReader?: Actor;
  /** A signed, installation-bound execution credential; never reaches personal memory. */
  run?: RunBinding;
  /** A standalone workspace grant; no hosted lease, installer impersonation or personal memory. */
  installation?: InstallationBinding;
  /** A workspace agent turn's credential (agent spec §7.3): writes re-check the turn. */
  agent?: AgentBinding;
  /**
   * A tool call of an agent's run (agents-rebuild-step-1 §4): a write made with
   * it commits together with the result of the action it carries out, under the
   * run's lease.
   */
  assignment?: {
    lease: { workspaceId: string; jobId: string; runId: string; fence: string };
    actionId: string;
    /** The grant this request holds. A newer grant of the same action refuses it. */
    nonce: string;
    /** A batch saves its committed prefix under the same action and dispatch fence. */
    batch?: { saved: unknown[]; prefix?: unknown[] };
    result: (output: unknown) => unknown;
    recordIds: (output: unknown) => string[];
    /** Looks at a record right after its fields are written, and throws to undo the write. */
    written?: (tx: Tx, written: WrittenRecord) => Promise<void>;
    /** Set in a test: takes the result of a write that is complete, and throws to undo it. */
    hold?: (output: unknown) => never;
  };
  /**
   * Members whose schedule is only what Retainer's records say, for an agent told
   * so: a calendar read leaves out the calendars they connected.
   */
  recordsOnlyMembers?: readonly string[];
  /** Browser authority, or the internal reference carried by a staff chat turn. */
  staff?: StaffBinding;
  /** The API key the request came with, by its hash: a chat minted from it re-checks it (agent spec §7.3). */
  apiKey?: { hash: string };
  scopes: readonly ApiKeyScope[];
  /** The signed-in person, in accounts mode. */
  userId?: string;
  /**
   * The person who connected the app, for an MCP OAuth token (accounts spec
   * 4.7). The caller is still an agent: `userId` stays unset.
   */
  connectedBy?: string;
  recorder?: RecorderIdentity & { schedule: boolean; linkedIn?: boolean };
  cli?: CliIdentity & { approvalId?: string; role: WorkspaceRole; userName: string };
  /**
   * The person whose personal memory this credential reaches, as `me`
   * (personal memory spec 4.3): the signed-in person, the person who
   * connected the app, or the person an API key works for. Unset for keys
   * that work for nobody and in key mode.
   */
  person?: CallerPerson;
  /**
   * This transaction has already settled that the caller acts for the person in
   * `userId`: by their trust, their own yes, or an open CLI window (agent-trust spec 11).
   */
  trusted?: true;
};

export type WrittenRecord = {
  schema: CompiledSchema;
  caller: Caller;
  record: { id: string; object: CompiledObject };
  /** The fields whose value the write set. One that waits for review is left out. */
  fields: readonly FieldState[];
};

export type CallerPerson = {
  id: string;
  name: string;
  /** How to ask again, inside a transaction, whether the credential still reaches the person. */
  check: PersonCheck;
};

/**
 * The credential behind `person`, re-checked through the same `SECURITY
 * DEFINER` function that authenticated it (4.3).
 */
export type PersonCheck =
  | { kind: 'session'; token: string }
  | { kind: 'oauth'; subject: string; workspace: string; client: string }
  | ({ kind: 'cli' } & CliIdentity)
  | { kind: 'key'; hash: string }
  /**
   * A workspace agent chat's person (agent spec §7.1): their membership,
   * through `retainer_agent_access`. `surface` is where they type; without it
   * the chat can never act for them (agent-trust spec 5).
   */
  | { kind: 'agent'; userId: string; surface?: 'chat' | { whatsapp: string } };

/**
 * One claimed turn of a workspace agent session (agent spec §6.3). Writes
 * re-check it in their own transaction: a cancelled, timed-out or replaced
 * turn writes nothing more. A turn minted from the CLI login also needs that
 * login's current write access (§6.7).
 */
export type AgentBinding = {
  sessionId: string;
  turnId: string;
  generation: number;
  cli?: CliIdentity;
  /**
   * A task's parent (agent spec §7.2): its writes and tool jobs take their
   * cause, origin and hops from it, and its grant holds only while the
   * parent waits on exactly this task (§9.2).
   */
  task?: AgentTaskParent;
};

/** Who waits for a task: a Job, or an extension invocation's job. */
export type AgentTaskParent =
  | { kind: 'extension'; jobId: string; installationId: string; mode: 'run' | 'test' | 'dry' }
  | {
      kind: 'job';
      mode: 'run';
      workspaceId: string;
      jobId: string;
      runId: string;
      fence: string;
      actionId: string;
      dispatchNonce: string;
    };

/** Only a `user` actor with `admin` scope is a human approval (3). */
export function canApproveDestructive(actor: Actor, scopes: readonly ApiKeyScope[]): boolean {
  return actor.type === 'user' && scopes.includes('admin');
}

export type RunBinding = {
  /** Absent/null is the original workspace scope. Both fields are set for member runs. */
  connectionId?: string | null;
  connectionGeneration?: number | null;
  /** Reviewed registration name, copied by the trusted executor for display only. */
  registrationName?: string;
  installationId: string;
  registrationId: string;
  generation: number;
  jobId: string;
  owner: string;
  fence: string;
  releaseDigest: string;
  /** The claimed job's function; a run credential acts only for its own job's function. */
  functionId: string;
  scopes: ('read' | 'write')[];
};

export type InstallationBinding = {
  installationId: string;
  registrationId: string;
  /** The installation grant this credential was issued for; release upgrades keep it. */
  grantGeneration: number;
  credentialId: string;
  kind: 'key' | 'oauth';
  scopes: ('read' | 'write')[];
  /**
   * What this request reacts to, from `Retainer-Caused-By`: feed positions
   * and tool calls (job IDs) of this installation. Its writes inherit their
   * server-recorded cause chains, so a hosted function that
   * caused the app's write is not triggered by it again (§9.4).
   */
  causedBy?: { changes: string[]; toolCalls: string[] };
};

/** The person whose private views and dashboards the caller also sees: the one an agent acts for, or the signed-in person (rule 1.4.4). */
export function viewReader(caller: Caller): Actor | undefined {
  return caller.viewReader ?? (caller.person && { type: 'user', id: caller.person.id });
}

/**
 * Who owns a private view or dashboard the caller saves (agent-trust spec 10):
 * the person an agent acts for, so they can see it.
 */
export function savedItemOwner(caller: Caller): Actor {
  const { actor, person } = caller;
  if (caller.run || caller.installation) return actor;
  if (caller.viewReader) return caller.viewReader;
  if (actor.type !== 'agent' || !person) return actor;
  // The actor's name also says whom it works for: "Claude for Dana".
  const via = actor.name?.replace(` for ${person.name}`, '');
  return { type: 'user', id: person.id, name: person.name, ...(via && { via }) };
}

/** Whether the caller could see a deleted item when it was there. */
export function seesSavedItem(caller: Caller, row: { visibility: string; created_by: Actor }) {
  return (
    row.visibility === 'workspace' ||
    (!caller.staff &&
      (sameActor(row.created_by, caller.actor) ||
        sameActor(row.created_by, savedItemOwner(caller))))
  );
}

/** The person whose personal memory a caller reads, and whom `me` means: none for a run or an extension. */
export function readPerson(caller: Caller): CallerPerson | undefined {
  return caller.run || caller.installation ? undefined : caller.person;
}

/** Members' emails go to the workspace's people and agents, never to an extension (member-field spec §11). */
export function seesMemberEmails(caller: Pick<Caller, 'run' | 'installation'>): boolean {
  return !caller.run && !caller.installation;
}
