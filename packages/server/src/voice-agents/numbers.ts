import { randomUUID } from 'node:crypto';
import type { Actor, VoiceNumber } from '@retainer/shared';
import { recordNumber, reservedVoiceLine, wakeNumberWaits } from '../db/automation-decisions.js';
import type { Tx } from '../db/tx.js';
import { AppError, notFound } from '../errors.js';
import { lockPhoneBudget } from '../voice-agent-runtime/phone-lock.js';
import { voiceAutomationImpact } from './automation-impact.js';

/**
 * A phone number belongs to the workspace; a line says which voice agent
 * answers it (agent-trust spec 7). Callers hold the job configuration lock
 * exclusively. The phone lock is taken before any voice agent row, in the
 * order an incoming call takes them.
 */

/** The workspace's numbers. An archived agent keeps its line but answers nobody, so it is not named. */
export async function workspaceNumbers(tx: Tx, workspaceId: string): Promise<VoiceNumber[]> {
  const rows = await tx<
    {
      id: string;
      number: string;
      whatsapp: boolean;
      agent_id: string | null;
      agent: string | null;
    }[]
  >`select n.id,n.number,n.whatsapp,a.id as agent_id,a.name as agent from customer_numbers n
    left join voice_agent_lines l on l.workspace_id=n.workspace_id and l.number_id=n.id
      and l.detached_at is null
    left join voice_agents a on a.workspace_id=l.workspace_id and a.id=l.agent_id
      and a.pause_reason is distinct from 'archived'
    where n.workspace_id=${workspaceId} and n.provider='twilio' and n.unassigned_at is null
    order by n.number`;
  return rows.map(({ agent_id, agent, ...row }) => ({
    ...row,
    answeredBy: agent_id ? { agentId: agent_id, name: agent ?? '' } : null,
  }));
}

/** Ends a line. Calls already started finish; its call follow-up stops starting. */
export async function detachLine(tx: Tx, workspaceId: string, lineId: string, actor: Actor) {
  const [line] = await tx<{ id: string }[]>`update voice_agent_lines
    set detached_at=clock_timestamp(),detached_by=${tx.json(actor)}
    where workspace_id=${workspaceId} and id=${lineId} and detached_at is null returning id`;
  if (!line) return false;
  await tx`update job_triggers set status='blocked',blocked_code='line_detached',updated_at=clock_timestamp()
    where workspace_id=${workspaceId} and status='enabled' and source_kind='inbound_call'
      and source_spec->>'lineId'=${lineId}`;
  return true;
}

export async function numberLine(tx: Tx, workspaceId: string, numberId: string) {
  const [line] = await tx<{ id: string; agent_id: string; name: string; archived: boolean }[]>`
    select l.id,l.agent_id,a.name,a.pause_reason is not distinct from 'archived' as archived from voice_agent_lines l
    join voice_agents a on a.workspace_id=l.workspace_id and a.id=l.agent_id
    where l.workspace_id=${workspaceId} and l.number_id=${numberId} and l.detached_at is null`;
  return line;
}

/**
 * Lets the agent use accounts on a line it was just given. The member who gives
 * it the line allows their own. An owner who allowed the agent before it had a
 * number allowed its first one; any later line waits for them.
 */
async function allowAccounts(
  tx: Tx,
  { workspaceId, agentId, memberId }: { workspaceId: string; agentId: string; memberId?: string },
  lineId: string,
) {
  await tx`update voice_agent_lines l set account_owners=array(
      select unnest(l.account_owners)
      union select ${memberId ?? null}::text where ${memberId ?? null}::text is not null
      union select o.value->>'id' from voice_agents a
        join voice_agent_versions v on v.workspace_id=a.workspace_id and v.id=a.active_version_id
        cross join lateral jsonb_each(v.contracts->'owners') o
        where a.workspace_id=l.workspace_id and a.id=l.agent_id and o.value->'inboundLines'='[]'::jsonb
          and not exists(select 1 from voice_agent_lines other where other.workspace_id=l.workspace_id
            and other.agent_id=l.agent_id and other.id<>l.id and other.number_id is not null
            and o.value->>'id'=any(other.account_owners)))
    where l.workspace_id=${workspaceId} and l.agent_id=${agentId} and l.id=${lineId}`;
}

/**
 * Makes one voice agent answer a number, moving it from any other. Going back
 * to an agent that answered it before reopens that line, and the call
 * follow-up that the move had blocked.
 */
export async function attachNumber(
  tx: Tx,
  input: {
    workspaceId: string;
    agentId: string;
    numberId: string;
    actor: Actor;
    /** The member who decided this, whose own accounts the agent may then use on the line. */
    memberId?: string;
  },
) {
  const { workspaceId, agentId, numberId, actor } = input;
  await lockPhoneBudget(tx);
  const [number] = await tx<{ number: string }[]>`select number from customer_numbers
    where workspace_id=${workspaceId} and id=${numberId} and provider='twilio' and unassigned_at is null`;
  if (!number) throw notFound('workspace phone number', { numberId });
  const current = await numberLine(tx, workspaceId, numberId);
  if (current?.agent_id === agentId) {
    await allowAccounts(tx, input, current.id);
    return { lineId: current.id, number: number.number, previous: null, changed: false };
  }
  const [agent] = await tx<
    { active_version_id: string | null; pause_reason: string | null; voice: boolean }[]
  >`select a.active_version_id,a.pause_reason,
      coalesce(v.definition->'voice' is not null,true) as voice
    from voice_agents a left join voice_agent_versions v
      on v.workspace_id=a.workspace_id and v.id=a.active_version_id
    where a.workspace_id=${workspaceId} and a.id=${agentId} for no key update of a`;
  if (!agent) throw notFound('voice agent', { id: agentId });
  const reserved = await reservedVoiceLine(tx, workspaceId, agentId);
  if (!agent.active_version_id && !reserved)
    throw new AppError(409, 'voice_agent_unpublished', 'Publish the voice agent first.');
  if (agent.pause_reason === 'archived')
    throw new AppError(409, 'voice_agent_archived', 'This voice agent is archived.');
  const impact = await voiceAutomationImpact(tx, workspaceId, agentId);
  if (current) await detachLine(tx, workspaceId, current.id, actor);
  const previous =
    current && !current.archived ? { agentId: current.agent_id, name: current.name } : null;
  const [before] = await tx<{ id: string }[]>`select id from voice_agent_lines
    where workspace_id=${workspaceId} and agent_id=${agentId} and number_id=${numberId}
    order by detached_at desc nulls last limit 1`;
  let lineId = before?.id;
  if (lineId) {
    await tx`update voice_agent_lines set detached_at=null,detached_by=null
      where workspace_id=${workspaceId} and id=${lineId}`;
    await tx`update job_triggers set status='enabled',blocked_code=null,updated_at=clock_timestamp()
      where workspace_id=${workspaceId} and status='blocked' and blocked_code='line_detached'
        and source_kind='inbound_call' and source_spec->>'lineId'=${lineId}`;
  } else {
    const free =
      reserved && !(await tx`select 1 from voice_agent_lines where id=${reserved}`).length;
    lineId = free ? reserved : randomUUID();
    await tx`insert into voice_agent_lines(id,workspace_id,agent_id,number_id,created_by)
      values(${lineId},${workspaceId},${agentId},${numberId},${tx.json(actor)})`;
  }
  await allowAccounts(tx, input, lineId);
  const { revision } = await voiceAutomationImpact(tx, workspaceId, agentId);
  await recordNumber(tx, workspaceId, agentId, { before: impact.revision, after: revision });
  await wakeNumberWaits(tx, workspaceId);
  return { lineId, number: number.number, previous, changed: true };
}
