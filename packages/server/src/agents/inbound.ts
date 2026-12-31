import { WHATSAPP_IDLE } from '../agent-runtime/whatsapp.js';
import type { Sql } from '../db/client.js';
import { jsonValue, type Tx } from '../db/tx.js';
import { requestHash } from '../idempotency.js';
import { lockPlanRouting, routeJobDelivery, saveReceipt } from '../job-runtime/delivery.js';
import type { JobInput, JobView } from '../job-runtime/types.js';
import { liveJobStates } from '../job-runtime/types.js';
import { keepReceived, lockChat, type ReceivedMessage } from '../whatsapp-channel/messages.js';
import { type Address, addressOwner, lockAddress, takeAddress } from './addresses.js';
import { lockJobFocus } from './sources.js';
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
export async function receiveWhatsApp(sql: Sql, message: ReceivedMessage): Promise<void> {
  const [route] = await sql<{ workspace: string | null }[]>`
    select retainer_customer_message_workspace(${message.to},${message.sid}) as workspace`;
  const workspaceId = route?.workspace;
  if (!workspaceId) return;
  const done = await untilStill(sql, workspaceId, async (tx) => {
    await receive(tx, workspaceId, message);
    return true;
  });
  // Twilio sends it again, and nothing of it was kept.
  if (!done) throw new Error('the owner of a WhatsApp conversation kept changing');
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
  // Without a trigger there is no agent, and only the locks of the configuration are taken.
  const version = await beginStart(tx, workspaceId, answering?.plan_id ?? null, []);
  // The configuration is locked now, and an operator changes a number only under that lock.
  if ((await receiving())?.id !== number.id) throw new Moved();
  const chat = await lockChat(tx, workspaceId, {
    number: number.number,
    contact: message.from,
    at: message.at,
  });
  if (!(await keepReceived(tx, workspaceId, chat.id, message)) || hidden) return;
  await lockAddress(tx, workspaceId, address);
  const owner = await addressOwner(tx, workspaceId, address);
  if (owner?.jobId !== expected?.jobId) throw new Moved();
  const { records, targets } = await personTargets(tx, workspaceId, message.from);
  // Only the signed webhook supplies WaId. A CRM match could be a shared customer line.
  const [teammate] =
    !records.length && message.verifiedPhone && message.from === `+${message.verifiedPhone}`
      ? await tx<{ id: string; name: string }[]>`
        select l.user_id as id,m.name from agent_whatsapp_links l
        join retainer_workspace_members() m on m.user_id=l.user_id
        where l.workspace_id=${workspaceId} and l.phone=${message.verifiedPhone} and l.phone_match
          and l.activated_at < ${message.at} and l.last_used_at > clock_timestamp() - ${WHATSAPP_IDLE}::interval
          and not m.disabled and m.role in ('admin','editor') and not exists (select 1 from agent_whatsapp_blocks b
            where b.workspace_id=l.workspace_id and b.user_id=l.user_id)`
      : [];
  // A reference addresses the work without transferring its customer's conversation
  // or turning this phone into a credential for the question API.
  const body = message.body.trim();
  if (teammate && body.startsWith('#')) {
    const [, assignment, guidance] =
      /^#([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+([\s\S]+)$/i.exec(body) ??
      [];
    if (!assignment || !guidance) return;
    const planId = owner?.planId ?? answering?.plan_id;
    if (!planId) return;
    await lockPlanRouting(tx, workspaceId, planId);
    // Lock before checking the question so a concurrent ask cannot be missed.
    const [live] = await tx`select 1 from jobs j where j.workspace_id=${workspaceId}
      and j.plan_id=${planId} and j.id=${assignment} and j.plan_kind='agent' and j.test is null
      and j.state in ${tx(liveJobStates)} for update of j`;
    if (!live) return;
    const [other] = await tx`select 1 from job_questions where workspace_id=${workspaceId}
      and job_id=${assignment} and closed_at is null and recipient_user_id<>${teammate.id}`;
    if (other) return;
    await routeJobDelivery(tx, workspaceId, {
      planId,
      sourceKind: 'whatsapp_message',
      sourceScope: number.id,
      sourceId: message.sid,
      kind: 'message',
      payload: jsonValue({
        channel: 'whatsapp',
        teammate,
        text: messageText({ text: guidance, attachment: message.attachment }),
        messageId: message.sid,
      }) as JobInput,
      jobIds: [assignment],
    });
    return;
  }
  const said = jsonValue({
    channel: 'whatsapp',
    messageId: message.sid,
    from: message.from,
    ...(teammate ? { teammate } : message.profileName ? { name: message.profileName } : {}),
    text: messageText({ text: body || null, attachment: message.attachment }),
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
