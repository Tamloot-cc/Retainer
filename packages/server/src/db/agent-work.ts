import type { AutomationChannel, VoiceAgentDefinition } from '@retainer/shared';
import type { Fragment } from 'postgres';
import type { Tx } from './tx.js';

/**
 * An agent and its work (automation-agents §9.2): the agent is a voice agent,
 * and its work between conversations is the one shared plan that belongs to it.
 */

/**
 * Whether the agent a plan row belongs to is paused, for any reason. The plan
 * keeps its own status: the engine holds its work until the agent resumes.
 */
export function agentHolds(tx: Tx, plan: Fragment) {
  return tx`exists(select 1 from voice_agents held where held.workspace_id=${plan}.workspace_id
    and held.id=${plan}.agent_id and held.pause_reason is not null)`;
}

/** Whether a plan row's work waits: it is paused itself, or its agent is. */
export function planWaits(tx: Tx, plan: Fragment) {
  return tx`(${plan}.status='paused' or ${agentHolds(tx, plan)})`;
}

/**
 * Whether a person turned this channel off for a job: on its automation, or on
 * the one whose phone number the job would call or write from.
 */
export async function jobChannelOff(
  tx: Tx,
  workspaceId: string,
  jobId: string,
  channel: AutomationChannel,
) {
  const [off] = await tx`select 1 from jobs j
    join job_plans p on p.workspace_id=j.workspace_id and p.id=j.plan_id
    left join voice_agents a on a.workspace_id=p.workspace_id and a.id=p.agent_id
    where j.workspace_id=${workspaceId} and j.id=${jobId} and (
      ${channel}=any(coalesce(a.channels_off,p.channels_off))
      or exists(select 1 from voice_agents s where s.workspace_id=j.workspace_id
        and ${channel}=any(s.channels_off)
        and s.id::text=case ${channel}::text
          when 'phone' then j.authority#>>'{calls,agentId}'
          when 'whatsapp' then (select l.agent_id::text from voice_agent_lines l
            where l.workspace_id=j.workspace_id and l.detached_at is null
              and l.number_id::text=j.authority#>>'{messages,numberId}') end))`;
  return !!off;
}

/** The plan that belongs to an agent, unless it was archived. */
export async function agentPlan(tx: Tx, workspaceId: string, agentId: string) {
  const [plan] = await tx<{ id: string; status: string }[]>`
    select id,status from job_plans
    where workspace_id=${workspaceId} and agent_id=${agentId} and status<>'archived'`;
  return plan;
}

/** The agent a plan belongs to, if it does. */
export async function planAgent(tx: Tx, workspaceId: string, planId: string) {
  const [agent] = await tx<{ id: string; name: string; pause_reason: string | null }[]>`
    select a.id,a.name,a.pause_reason from job_plans p
    join voice_agents a on a.workspace_id=p.workspace_id and a.id=p.agent_id
    where p.workspace_id=${workspaceId} and p.id=${planId}`;
  return agent;
}

/** Whether a job is an assignment: work of a plan that belongs to an agent. */
export async function isAssignment(tx: Tx, workspaceId: string, jobId: string) {
  const [row] = await tx`select 1 from jobs j
    join job_plans p on p.workspace_id=j.workspace_id and p.id=j.plan_id
    where j.workspace_id=${workspaceId} and j.id=${jobId} and p.agent_id is not null`;
  return !!row;
}

/** What the agent works toward, from the plan that belongs to it. */
export type AgentGoal = { goal: string; completionCriteria: string };

/** The live version of the agent behind a job, and the goal that job works toward. */
export async function jobAgent(tx: Tx, workspaceId: string, jobId: string) {
  const [agent] = await tx<{ definition: VoiceAgentDefinition; work: AgentGoal }[]>`
    select v.definition||jsonb_build_object('name',a.name) as definition,
      jsonb_build_object('goal',w.goal,'completionCriteria',w.completion_criteria) as work
    from jobs j join job_plans p on p.workspace_id=j.workspace_id and p.id=j.plan_id
    join job_plan_versions w on w.workspace_id=j.workspace_id and w.id=j.version_id
    join voice_agents a on a.workspace_id=p.workspace_id and a.id=p.agent_id
    join voice_agent_versions v on v.workspace_id=a.workspace_id and v.id=a.active_version_id
    where j.workspace_id=${workspaceId} and j.id=${jobId}`;
  return agent;
}

/** The goal an agent's live plan sets, for its conversations. */
export async function agentGoal(tx: Tx, workspaceId: string, agentId: string | null) {
  if (!agentId) return;
  const [work] = await tx<AgentGoal[]>`
    select v.goal,v.completion_criteria as "completionCriteria" from job_plans p
    join job_plan_versions v on v.workspace_id=p.workspace_id and v.id=p.active_version_id
    where p.workspace_id=${workspaceId} and p.agent_id=${agentId} and p.status<>'archived'`;
  return work;
}

/** Whether the owner of an account still allows an agent to use it, locked until the end. */
export async function ownerConsents(
  tx: Tx,
  workspaceId: string,
  { proposalId, ownerId }: { proposalId: string; ownerId: string },
) {
  const [consent] = await tx`select 1 from voice_agent_proposals
    where workspace_id=${workspaceId} and id=${proposalId}
      and account_decisions->${ownerId}::text->>'allowed'='true'
      and account_decisions->${ownerId}::text->>'revokedAt' is null
    for share`;
  return !!consent;
}

type RecentSend = {
  kind: string;
  operation: string;
  status: string;
  at: Date;
};

/**
 * What the workspace's agents sent or started sending these people lately, in
 * conversations and in assignments. It informs the agent and blocks nothing
 * (shared-agent-capabilities §6): someone may want the same thing sent twice.
 */
export function recentSends(tx: Tx, recordIds: readonly string[], exceptJob: string | null = null) {
  const ids = [...recordIds];
  return tx<RecentSend[]>`
    (select a.kind,a.operation,a.status,a.created_at as at from jobs j
      join job_actions a on a.workspace_id=j.workspace_id and a.job_id=j.id
      where j.focus_record_id=any(${ids}::uuid[]) and a.effect_class='send'
        and a.status<>'failed' and a.created_at>now()-interval '7 days' and j.test is null
        and j.id is distinct from ${exceptJob}::uuid
      order by a.created_at desc limit 5)
    union all
    (select 'conversation' as kind,a.name as operation,
        case a.result->>'outcome' when 'done' then 'done' when 'unknown' then 'unknown'
          else 'pending' end as status,a.created_at as at
      from customer_action_calls a
      where a.effect='send' and a.touched_records ?| ${ids}::text[]
        and a.created_at>now()-interval '7 days'
        and coalesce(a.result->>'outcome','')<>'refused'
      order by a.created_at desc limit 5)
    order by at desc limit 5`;
}

/** An agent's live assignments about the people in a conversation, most recent first. */
export async function agentAssignments(tx: Tx, agentId: string, recordIds: readonly string[]) {
  if (!recordIds.length) return [];
  return tx<
    {
      focus: string;
      started_at: Date;
      next_at: Date | null;
      next_reason: string | null;
      notes: Record<string, unknown>;
    }[]
  >`select j.focus_record_id as focus,j.started_at,j.timer_at as next_at,
      j.timer_reason as next_reason,j.notes
    from jobs j join job_plans p on p.workspace_id=j.workspace_id and p.id=j.plan_id
    where p.agent_id=${agentId} and j.ended_at is null
      and j.focus_record_id=any(${[...recordIds]}::uuid[])
    order by j.started_at desc,j.id limit 3`;
}
