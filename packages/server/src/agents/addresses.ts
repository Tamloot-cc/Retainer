import { readAction, refuseReserved } from '../assignment-runtime/actions.js';
import { admitJob } from '../assignment-runtime/authority.js';
import { lockJobThread } from '../assignment-runtime/delivery.js';
import { testOf } from '../assignment-runtime/state.js';
import {
  type AssignmentLease,
  type JobAction,
  type JobThreadIdentity,
  type Json,
  liveJobStates,
} from '../assignment-runtime/types.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, jsonValue, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';

/**
 * Whose conversation it is (agents-rebuild-step-3 §5.1). An address is a
 * channel, a number of the workspace and a person's number. One live
 * assignment owns it, whichever agent it belongs to, for as long as it lives.
 */

const ADDRESS_CHANNELS = ['whatsapp', 'phone'] as const;
export type AddressChannel = (typeof ADDRESS_CHANNELS)[number];
export type Address = {
  channel: AddressChannel;
  numberId: string;
  /** The workspace's own number, kept with the address. */
  number: string;
  /** The person's number. */
  person: string;
};
export type AddressOwner = {
  jobId: string;
  planId: string;
  agent: string;
  goal: string | null;
};

/** Whether the row `t` of `assignment_threads` is an address. The rest are email threads. */
export const isAddress = (tx: Tx) => tx`t.provider=any(${[...ADDRESS_CHANNELS]}::text[])`;

const identity = ({ channel, numberId, person }: Address): JobThreadIdentity => ({
  provider: channel,
  accountId: numberId,
  providerThreadId: person,
});

/**
 * Held until the transaction ends. Taken after the chat's lock and before any
 * job's. Whoever takes one address of a person may take the other one with it,
 * so both are locked, always in the same order.
 */
export async function lockAddress(tx: Tx, workspaceId: string, address: Address) {
  for (const channel of ADDRESS_CHANNELS)
    await lockJobThread(tx, workspaceId, identity({ ...address, channel }));
}

/**
 * What makes the assignment `j` of the address `t` its owner: it lives, and the
 * version of its agent that runs now has the channel on this number.
 */
const owns = (tx: Tx) => tx`j.state=any(${[...liveJobStates]}::text[])
  and v.definition#>>array['channels',t.provider,'numberId']=t.account_id::text`;

/**
 * The live assignment that owns an address. One whose agent no longer has the
 * channel on this number is not an owner: it could not answer.
 */
export async function addressOwner(
  tx: Tx,
  workspaceId: string,
  { channel, numberId, person }: Pick<Address, 'channel' | 'numberId' | 'person'>,
): Promise<AddressOwner | undefined> {
  const [row] = await tx<AddressOwner[]>`select j.id as "jobId",j.agent_id as "planId",
      v.name as agent,j.input->>'goal' as goal
    from assignment_threads t join assignments j on j.workspace_id=t.workspace_id and j.id=t.assignment_id
      join agents p on p.workspace_id=j.workspace_id and p.id=j.agent_id
      join agent_versions v on v.workspace_id=p.workspace_id and v.id=p.active_version_id
    where t.workspace_id=${workspaceId} and t.provider=${channel} and t.account_id=${numberId}
      and t.provider_thread_id=${person} and ${owns(tx)}`;
  return row;
}

async function takeOne(
  tx: Tx,
  workspaceId: string,
  address: Address,
  jobId: string,
  actionId: string | null,
) {
  const { provider, accountId, providerThreadId } = identity(address);
  const binding = { provider, numberId: address.numberId, number: address.number };
  await tx`insert into assignment_threads(workspace_id,provider,account_id,provider_thread_id,assignment_id,
      first_action_id,account_binding)
    values(${workspaceId},${provider},${accountId},${providerThreadId},${jobId},${actionId},
      ${tx.json(jsonValue(binding))})
    on conflict (workspace_id,provider,account_id,provider_thread_id) do update
      set assignment_id=excluded.assignment_id,first_action_id=excluded.first_action_id,
        account_binding=excluded.account_binding
      where assignment_threads.assignment_id<>excluded.assignment_id`;
}

/**
 * Gives a free address to an assignment, and with it the person's other one on
 * the same number where its agent can use it and nobody has it: a call back
 * then reaches whoever wrote. The caller holds the address and saw no other owner.
 */
export async function takeAddress(
  tx: Tx,
  workspaceId: string,
  address: Address,
  jobId: string,
  /** The send that takes it. None when the person wrote or called first. */
  actionId: string | null = null,
) {
  await takeOne(tx, workspaceId, address, jobId, actionId);
  for (const channel of ADDRESS_CHANNELS) {
    if (channel === address.channel) continue;
    const [usable] = await tx`select 1 from assignments j
      join agents p on p.workspace_id=j.workspace_id and p.id=j.agent_id
      join agent_versions v on v.workspace_id=p.workspace_id and v.id=p.active_version_id
      where j.workspace_id=${workspaceId} and j.id=${jobId}
        and v.definition#>>array['channels',${channel}::text,'numberId']=${address.numberId}`;
    const other = { ...address, channel };
    if (usable && !(await addressOwner(tx, workspaceId, other)))
      await takeOne(tx, workspaceId, other, jobId, actionId);
  }
}

/**
 * A send that was refused for certain gives back the addresses it took, unless
 * something else has used them since: the person wrote, or another send went out.
 */
export async function releaseAddress(
  tx: Tx,
  workspaceId: string,
  address: Address,
  by: { jobId: string; actionId: string },
) {
  for (const channel of ADDRESS_CHANNELS)
    await releaseOne(tx, workspaceId, { ...address, channel }, by);
}

async function releaseOne(
  tx: Tx,
  workspaceId: string,
  address: Address,
  { jobId, actionId }: { jobId: string; actionId: string },
) {
  const { provider, accountId, providerThreadId } = identity(address);
  await tx`delete from assignment_threads t where t.workspace_id=${workspaceId}
    and t.provider=${provider} and t.account_id=${accountId}
    and t.provider_thread_id=${providerThreadId} and t.assignment_id=${jobId}
    and t.first_action_id=${actionId}
    and not exists(select 1 from assignment_inbox i where i.workspace_id=t.workspace_id
      and i.assignment_id=t.assignment_id and i.payload->>'channel'=${address.channel}
      and i.payload->>'from'=${address.person})
    and not exists(select 1 from customer_conversations c where ${address.channel === 'phone'}
      and c.workspace_id=t.workspace_id and c.assignment_id=t.assignment_id and c.direction='inbound'
      and c.from_number_id=${address.numberId} and c.caller_number=${address.person})
    and not exists(select 1 from assignment_actions a where a.workspace_id=t.workspace_id
      and a.assignment_id=t.assignment_id and a.id<>${actionId} and a.effect_class='send'
      and a.dispatch_state='submitted' and a.status<>'failed'
      and a.resolved_input->>'numberId'=${address.numberId}
      and a.resolved_input->>'to'=${address.person})`;
}

/** The addresses an assignment owns, in the order it got them. A message on one wakes it. */
export async function ownedAddresses(
  tx: Tx,
  workspaceId: string,
  jobId: string,
): Promise<Address[]> {
  // A test claims nothing. It goes on as if it had the conversation it was given.
  const test = await testOf(tx, workspaceId, jobId);
  if (test) return test.addresses ?? [];
  return tx<Address[]>`select t.provider as channel,t.account_id as "numberId",
      t.account_binding->>'number' as number,t.provider_thread_id as person
    from assignment_threads t join assignments j on j.workspace_id=t.workspace_id and j.id=t.assignment_id
      join agents p on p.workspace_id=j.workspace_id and p.id=j.agent_id
      join agent_versions v on v.workspace_id=p.workspace_id and v.id=p.active_version_id
    where t.workspace_id=${workspaceId} and t.assignment_id=${jobId}
      and ${isAddress(tx)} and ${owns(tx)}
    order by t.created_at,t.provider,t.provider_thread_id`;
}

/** Thrown inside a transaction to undo what it prepared, then told to the model. */
export class SendRefused extends AppError {
  constructor(
    code: string,
    message: string,
    readonly told: Record<string, unknown> = {},
  ) {
    super(409, code, message, told);
  }
}

/** Keeps why a send was not granted, unless another request has settled or sent it meanwhile. */
export const refuseSend = (
  sql: Sql,
  lease: AssignmentLease,
  actionId: string,
  { code, message, told }: SendRefused,
): Promise<JobAction> =>
  inWorkspace(sql, lease.workspaceId, async (tx) => {
    await admitJob(tx, lease);
    const now = await readAction(tx, lease.workspaceId, lease.jobId, actionId, true);
    if (now.status !== 'pending' || now.dispatch_state !== 'reserved') return now;
    return refuseReserved(tx, now, code, jsonValue({ message, ...told }) as Json);
  });

/** Refuses a send to a person whom another assignment is talking to, and says how to reach that one. */
export async function refuseOwned(tx: Tx, workspaceId: string, address: Address, jobId: string) {
  const owner = await addressOwner(tx, workspaceId, address);
  if (!owner || owner.jobId === jobId) return;
  throw new SendRefused(
    'address_owned',
    `Another assignment is in conversation with this person: ${owner.agent}${owner.goal ? `, “${owner.goal}”` : ''}.`,
    {
      fix: 'Send it what you want said with assignment_message and its assignment ID. It can answer you the same way.',
      owner: { assignmentId: owner.jobId, agent: owner.agent, goal: owner.goal },
    },
  );
}
