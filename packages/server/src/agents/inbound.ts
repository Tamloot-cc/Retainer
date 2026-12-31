import { linkedTeammate } from '../agent-runtime/whatsapp.js';
import type { Sql } from '../db/client.js';
import { jsonValue, lockSchemaShared, type Tx } from '../db/tx.js';
import { requestHash } from '../idempotency.js';
import { lockJobMember } from '../job-runtime/authority.js';
import { lockPlanRouting, routeJobDelivery, saveReceipt } from '../job-runtime/delivery.js';
import type { JobInput, JobView } from '../job-runtime/types.js';
import { keepReceived, lockChat, type ReceivedMessage } from '../whatsapp-channel/messages.js';
import { type Address, addressOwner, lockAddress, takeAddress } from './addresses.js';
import { lockJobFocus } from './sources.js';
import { steer } from './steer.js';
import {
  beginStart,
  type Fired,
  Moved,
  memberLost,
  startOrWake,
  triggerRow,
  untilStill,
} from './triggers.js';
import { type AgentNumber, messageText, personTargets } from './whatsapp.js';

/**
 * A WhatsApp message to a workspace's number, for its agents
 * (agents-rebuild-step-3 §5.2). It is saved and routed in one transaction: to
 * the live assignment that owns the address, else to a new one a trigger
 * starts, else to nobody. Whoever it woke is told once that has committed.
 */
export async function receiveWhatsApp(
  sql: Sql,
  message: ReceivedMessage,
): Promise<string | undefined> {
  const [route] = await sql<{ workspace: string | null }[]>`
    select retainer_customer_message_workspace(${message.to},${message.sid}) as workspace`;
  const workspaceId = route?.workspace;
  if (!workspaceId) return;
  const done = await untilStill(sql, workspaceId, async (tx) => ({
    prompt: await receive(tx, workspaceId, message),
  }));
  // Twilio sends it again, and nothing of it was kept.
  if (!done) throw new Error('the owner of a WhatsApp conversation kept changing');
  return done.prompt;
}

/** The trigger that answers new conversations on a number. Which of several is not specified. */
export async function answeringTrigger(
  tx: Tx,
  workspaceId: string,
  channel: Address['channel'],
  numberId: string,
) {
  const [row] = await tx<{ id: string; plan_id: string }[]>`select t.id,t.plan_id
    from job_triggers t join job_plans p on p.workspace_id=t.workspace_id and p.id=t.plan_id
    where t.workspace_id=${workspaceId} and t.status='enabled' and t.source_kind=${channel}
      and t.source_spec->>'numberId'=${numberId} and p.kind='agent'
      and p.status in ('active','paused') and p.active_version_id is not null
    order by t.enabled_at,t.id limit 1`;
  return row;
}

async function receive(tx: Tx, workspaceId: string, message: ReceivedMessage) {
  const receiving = async () =>
    (
      await tx<AgentNumber[]>`select id,number,whatsapp from customer_numbers
        where workspace_id=${workspaceId} and number=${message.to} and provider='twilio'
          and whatsapp and unassigned_at is null`
    )[0];
  const number = await receiving();
  if (!number) return;
  // WhatsApp's ID for someone who hides their number: nobody can write back, so it is only kept.
  const hidden = !message.from.startsWith('+');
  const address: Address = {
    channel: 'whatsapp',
    numberId: number.id,
    number: number.number,
    person: message.from,
  };
  const expected = hidden ? undefined : await addressOwner(tx, workspaceId, address);
  const answering =
    hidden || expected ? undefined : await answeringTrigger(tx, workspaceId, 'whatsapp', number.id);
  // Only the signed webhook supplies WaId.
  const phone =
    message.verifiedPhone && message.from === `+${message.verifiedPhone}`
      ? message.verifiedPhone
      : undefined;
  // The member is locked after the schema and before the configuration, as every start does.
  await lockSchemaShared(tx, workspaceId);
  const [candidate] = phone
    ? await tx<{ user_id: string }[]>`select user_id from agent_whatsapp_links
        where workspace_id=${workspaceId} and phone=${phone} and phone_match`
    : [];
  if (candidate) await lockJobMember(tx, workspaceId, candidate.user_id);
  // Without a trigger there is no agent, and only the locks of the configuration are taken.
  const version = await beginStart(tx, workspaceId, answering?.plan_id ?? null, []);
  // The configuration is locked now, and an operator changes a number only under that lock.
  if ((await receiving())?.id !== number.id) throw new Moved();
  const chat = await lockChat(tx, workspaceId, {
    number: number.number,
    contact: message.from,
    at: message.at,
  });
  const fresh = await keepReceived(tx, workspaceId, chat.id, message);
  if (hidden) return;
  // Only a prompt can be replayed. A retry can never enter ordinary delivery.
  if (!fresh) {
    if (!candidate) return;
    const [saved] =
      await tx`select 1 from whatsapp_number_messages where workspace_id=${workspaceId}
      and chat_id=${chat.id} and key=${message.sid} and reply_choices is not null`;
    if (!saved) return;
  }
  await lockAddress(tx, workspaceId, address);
  const owner = await addressOwner(tx, workspaceId, address);
  if (owner?.jobId !== expected?.jobId) throw new Moved();
  const { records, targets } = await personTargets(tx, workspaceId, message.from);
  // A CRM match could be a shared customer line.
  const teammate =
    !records.length && phone && candidate
      ? await linkedTeammate(tx, workspaceId, phone, message.at)
      : undefined;
  if (teammate && teammate.id !== candidate?.user_id) throw new Moved();
  if (teammate) {
    const plan = owner?.planId ?? answering?.plan_id;
    if (!plan && message.quotedSid !== undefined) return;
    if (plan) {
      const result = await steer(tx, workspaceId, chat.id, plan, teammate, message, !fresh);
      if (result !== false) return result;
    }
  }
  if (!fresh) return;
  const said = jsonValue({
    channel: 'whatsapp',
    messageId: message.sid,
    from: message.from,
    ...(teammate ? { teammate } : message.profileName ? { name: message.profileName } : {}),
    text: messageText({ text: message.body.trim() || null, attachment: message.attachment }),
    records,
    targets,
  }) as JobInput;
  if (owner) {
    const { disposition } = await routeJobDelivery(tx, workspaceId, {
      planId: owner.planId,
      sourceKind: 'whatsapp_message',
      sourceScope: number.id,
      sourceId: message.sid,
      kind: 'message',
      payload: said,
      jobIds: [owner.jobId],
    });
    // It ended since it was read.
    if (disposition !== 'delivered') throw new Moved();
    return;
  }
  if (!answering || !version) return;
  await startAnswering(tx, workspaceId, {
    answering,
    version,
    sourceKind: 'whatsapp',
    sourceId: message.sid,
    at: message.at,
    records,
    said,
    address,
  });
}

/**
 * Starts the assignment that answers a person who has none, and gives it their
 * address. The caller holds the address. Undefined when nobody answers: the
 * trigger's activity then says why.
 */
export async function startAnswering(
  tx: Tx,
  workspaceId: string,
  first: {
    answering: { id: string; plan_id: string };
    version: Fired['version'];
    sourceKind: 'whatsapp' | 'phone';
    sourceId: string;
    at: Date;
    records: readonly { id: string }[];
    said: JobInput;
    /** None for a caller who hides their number. */
    address: Address | null;
  },
): Promise<JobView | undefined> {
  const { answering, version, records, address } = first;
  // About the person only when exactly one record has the number.
  const [only, another] = records;
  const record = await lockJobFocus(tx, workspaceId, (!another && only?.id) || null);
  await lockPlanRouting(tx, workspaceId, answering.plan_id);
  const trigger = await triggerRow(tx, workspaceId, answering.id);
  if (trigger.status !== 'enabled') throw new Moved();
  const key = {
    planId: answering.plan_id,
    sourceKind: first.sourceKind,
    sourceScope: trigger.id,
    sourceId: first.sourceId,
  };
  const hash = requestHash({ trigger: trigger.id });
  const fired: Fired = { trigger, version, at: first.at, record, said: first.said };
  const started = (await memberLost(tx, workspaceId, fired))
    ? 'member_access_lost'
    : await startOrWake(tx, workspaceId, fired, key, hash, undefined);
  if (typeof started === 'string') {
    await saveReceipt(tx, workspaceId, key, hash, 'ignored', null, null, null, started);
    return undefined;
  }
  if (address) await takeAddress(tx, workspaceId, address, started.id);
  return started;
}
