import type { AccessItem, CustomerOutcome } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { resolveJobAction } from './actions.js';
import { lockPlanRouting, routeJobDelivery } from './delivery.js';
import { type JobAction, type JobGrantCeiling, liveJobStates } from './types.js';
import { jobWhatsAppAccess } from './whatsapp.js';

/** The columns of a conversation that decide which job its result wakes. */
export type CallForJobs = {
  id: string;
  workspace_id: string;
  channel: 'voice' | 'text';
  direction: 'inbound' | 'outbound';
  caller_number: string | null;
  line_id: string | null;
  job_id: string | null;
  job_action_id: string | null;
  provider_call_sid: string | null;
  started_at: Date | null;
  created_at: Date;
};

/** The voice shown in a review. Admission still pins the version active when it dials. */
export async function currentJobVoice(
  tx: Tx,
  workspaceId: string,
  calls: NonNullable<JobGrantCeiling['calls']>,
) {
  const [voice] = await tx<{ id: string }[]>`select v.id from voice_agents a
    join voice_agent_versions v on v.workspace_id=a.workspace_id and v.id=a.active_version_id
    join customer_numbers n on n.workspace_id=a.workspace_id and n.id=${calls.numberId}
    where a.workspace_id=${workspaceId} and a.id=${calls.agentId}
      and n.provider='twilio' and n.unassigned_at is null
      and v.definition->'voice' ? 'outboundGreeting'`;
  return voice?.id;
}

/** "Call people as Clinic follow-up, from +972…", for the reviews of a plan. */
async function jobCallsAccess(tx: Tx, workspaceId: string, grant: Pick<JobGrantCeiling, 'calls'>) {
  if (!grant.calls) return undefined;
  const [row] = await tx<{ name: string | null; number: string | null }[]>`select
    (select name from voice_agents where workspace_id=${workspaceId} and id=${grant.calls.agentId}) as name,
    (select number from customer_numbers where workspace_id=${workspaceId} and id=${grant.calls.numberId}) as number`;
  return {
    kind: 'call',
    agentId: grant.calls.agentId,
    numberId: grant.calls.numberId,
    agentName: row?.name ?? null,
    number: row?.number ?? null,
    text: `Call people as ${row?.name ?? 'a removed agent'}, from ${row?.number ?? 'a removed number'}`,
  } satisfies AccessItem;
}

/** The pages a grant names, with their titles. A removed page has none. */
export async function jobPageTitles(tx: Tx, workspaceId: string, ids: readonly string[] = []) {
  if (!ids.length) return [];
  const pages = await tx<{ id: string; title: string }[]>`select id,title from pages
    where workspace_id=${workspaceId} and id=any(${ids}::uuid[]) and deleted_at is null`;
  return ids.map((id) => ({ id, title: pages.find((page) => page.id === id)?.title ?? null }));
}

export async function jobExternalAccess(tx: Tx, workspace: string, grant: JobGrantCeiling) {
  const [call, messages, pages] = await Promise.all([
    jobCallsAccess(tx, workspace, grant),
    jobWhatsAppAccess(tx, workspace, grant),
    jobPageTitles(tx, workspace, grant.pages),
  ]);
  return [
    ...(call ? [call] : []),
    ...(messages ?? []),
    ...pages.map(
      ({ id, title }): AccessItem => ({
        kind: 'page',
        pageId: id,
        title,
        text: `Make links to ${title ? `the page “${title}”` : 'a removed page'}`,
      }),
    ),
  ];
}

/**
 * Settles a call's action once anything shows that Twilio took the call: its
 * answer, or a callback that arrives after the answer was lost. The caller
 * holds the conversation, which is always locked before the job.
 */
export async function confirmJobCall(tx: Tx, call: CallForJobs) {
  if (!call.job_action_id) return;
  const [action] = await tx<Pick<JobAction, 'dispatch_nonce' | 'dispatch_state' | 'status'>[]>`
    select dispatch_nonce,dispatch_state,status from job_actions
    where workspace_id=${call.workspace_id} and id=${call.job_action_id}`;
  if (
    !action?.dispatch_nonce ||
    action.dispatch_state !== 'submitted' ||
    !['pending', 'unknown'].includes(action.status)
  )
    return;
  await resolveJobAction(tx, call.workspace_id, call.job_action_id, action.dispatch_nonce, {
    status: 'done',
    result: { conversationId: call.id },
    ...(call.provider_call_sid ? { providerMessageId: call.provider_call_sid } : {}),
  });
}

/** The scope of the receipts that say an assignment already heard about a conversation. */
export const AGENT_CONVERSATION = 'agent_conversation';

/**
 * Tells an agent's assignments about a conversation someone started with it
 * (automation-agents §9.1): the live ones about anyone in its scope, which are
 * the ones it was shown. A job that called this person hears of their call back
 * from `deliverJobCall` instead. The plan needs no wake rule. If it has one, the change
 * feed skips a conversation with this receipt, so nothing wakes twice.
 */
export async function deliverToAssignments(
  tx: Tx,
  call: CallForJobs & { agent_id: string | null },
  recordIds: readonly string[],
  eventId: string,
) {
  if (call.direction !== 'inbound' || !call.agent_id || !recordIds.length) return;
  // A plan archived by itself may leave assignments to finish, and those still hear.
  const jobs = await tx<{ id: string; plan_id: string }[]>`select j.id,j.plan_id
    from jobs j join job_plans p on p.workspace_id=j.workspace_id and p.id=j.plan_id
    where j.workspace_id=${call.workspace_id} and p.agent_id=${call.agent_id}
      and not p.stop_on_retirement
      and j.focus_record_id in (select coalesce(merged_into_id,id) from records
        where workspace_id=${call.workspace_id} and id=any(${[...recordIds]}::uuid[]))
      and j.state=any(${[...liveJobStates]}::text[])
      and not exists(select 1 from job_inbox i where i.job_id=j.id and i.kind='call'
        and i.payload->>'conversationId'=${call.id})`;
  for (const planId of [...new Set(jobs.map((job) => job.plan_id))].toSorted()) {
    await lockPlanRouting(tx, call.workspace_id, planId);
    await routeJobDelivery(tx, call.workspace_id, {
      planId,
      sourceKind: 'record_event',
      sourceScope: AGENT_CONVERSATION,
      sourceId: call.id,
      kind: 'event',
      payload: { recordId: eventId },
      jobIds: jobs.filter((job) => job.plan_id === planId).map(({ id }) => id),
    });
  }
}

/**
 * Wakes the job a finished call belongs to (outbound spec §8), in the
 * transaction that logged its event. A call goes to the job that placed it. A
 * call back goes to the live job that last called that number from the line it
 * reached. Either is settled here, so the change feed starts or wakes nothing
 * from its event. A placed call is settled even when its job has ended.
 */
export async function deliverJobCall(
  tx: Tx,
  call: CallForJobs,
  result: { outcome: CustomerOutcome; summary: string; eventId: string | null },
) {
  // Nobody spoke on a missed call, so it answers nothing.
  if (call.channel !== 'voice' || result.outcome === 'missed') return;
  // An event that could not be logged may be logged by a later retry. The job heard once.
  const [settled] = await tx`select 1 from customer_conversations
    where id=${call.id} and settled_for_jobs`;
  if (settled) return true;
  const outbound = call.direction === 'outbound';
  if (!outbound && (!call.caller_number || !call.line_id)) return;
  const [job] = outbound
    ? await tx<{ id: string; plan_id: string }[]>`select id,plan_id from jobs
        where workspace_id=${call.workspace_id} and id=${call.job_id}`
    : await tx<{ id: string; plan_id: string }[]>`select j.id,j.plan_id
        from customer_conversations c
        join jobs j on j.workspace_id=c.workspace_id and j.id=c.job_id
        join voice_agent_lines l on l.workspace_id=c.workspace_id and l.id=${call.line_id}
          and l.number_id=c.from_number_id
        where c.workspace_id=${call.workspace_id} and c.direction='outbound'
          -- A voice agent's. An agent hears of a call back only when it answers it.
          and c.agent_id is not null
          and c.caller_number=${call.caller_number} and c.id<>${call.id}
          and (c.provider_call_sid is not null or c.started_at is not null)
          and c.created_at<${call.created_at} and j.state=any(${[...liveJobStates]}::text[])
        order by c.created_at desc,c.id desc limit 1`;
  // Stop and other deliveries lock the plan's routing before the job.
  if (job) await lockPlanRouting(tx, call.workspace_id, job.plan_id);
  // With no answer, callback or stream, nothing shows that a phone rang: the action stays Unknown.
  if (outbound && (call.provider_call_sid || call.started_at)) await confirmJobCall(tx, call);
  const delivered =
    job &&
    (await routeJobDelivery(tx, call.workspace_id, {
      planId: job.plan_id,
      sourceKind: 'customer_call',
      sourceScope: 'voice_agent',
      sourceId: call.id,
      kind: 'call',
      payload: {
        conversationId: call.id,
        actionId: outbound ? call.job_action_id : null,
        direction: call.direction,
        outcome: result.outcome,
        summary: result.summary,
        eventId: result.eventId,
      },
      jobIds: [job.id],
    }));
  if (!outbound && delivered?.disposition !== 'delivered') return false;
  await tx`update customer_conversations set settled_for_jobs=true where id=${call.id}`;
  return true;
}
