import {
  type AgentCapability,
  actionInChannel,
  type CapabilityLimit,
  type CustomerAction,
  type JobFence,
  type VoiceAgentDefinition,
} from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import type { CompiledSchema } from '../schema/compiled.js';
import { relationTargetIds } from '../schema/types.js';
import { assignmentLimit, peopleTypes } from './capabilities.js';

/** The objects a fence treats as family: the followed object and what its family fields name. */
function fencedTypes(schema: CompiledSchema, definition: VoiceAgentDefinition, fence: JobFence) {
  const types = new Set(peopleTypes(schema, definition));
  if (!fence.family.length) return [...types];
  for (const id of schema.entityTypeIds) {
    const object = schema.objectsById.get(id);
    const fields = fence.family.map((key) =>
      object?.activeFields.find((field) => field.key === key && field.type === 'relation'),
    );
    if (!object || fields.some((field) => !field)) continue;
    types.add(object.id);
    for (const field of fields)
      for (const target of field ? relationTargetIds(field.settings) : []) {
        const found = schema.objectsByUniversalId.get(target);
        if (found) types.add(found.id);
      }
  }
  return [...types];
}

/**
 * Where an agent has each of its capabilities, and why it lacks one somewhere.
 * One list for the web app, the API and other agents (shared-agent-capabilities §7).
 */
export async function agentCapabilities(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  agentId: string,
  definition: VoiceAgentDefinition,
  pages: boolean,
): Promise<AgentCapability[]> {
  const [setup] = await tx<
    { whatsapp: boolean; off: boolean; work: boolean; fence: JobFence | null }[]
  >`
    select exists(select 1 from voice_agent_lines l
        join customer_numbers n on n.workspace_id=l.workspace_id and n.id=l.number_id
        where l.workspace_id=${workspaceId} and l.agent_id=${agentId} and l.detached_at is null
          and n.whatsapp and n.unassigned_at is null) as whatsapp,
      exists(select 1 from voice_agents a where a.workspace_id=${workspaceId} and a.id=${agentId}
        and 'whatsapp'=any(a.channels_off)) as off,
      p.id is not null as work, v.grant_ceiling->'fence' as fence
    from (select 1) one
    left join job_plans p on p.workspace_id=${workspaceId} and p.agent_id=${agentId}
      and p.status<>'archived'
    left join job_plan_versions v on v.workspace_id=p.workspace_id and v.id=p.active_version_id`;
  const people = setup?.fence ? fencedTypes(schema, definition, setup.fence) : null;
  const needs = (action: CustomerAction): CapabilityLimit | null => {
    if (action.kind === 'page_link' && !pages) return 'pages_unavailable';
    if (action.kind === 'whatsapp_send' || action.kind === 'whatsapp_template') {
      if (!setup?.whatsapp) return 'no_whatsapp_number';
      if (setup.off) return 'whatsapp_off';
    }
    return null;
  };
  return definition.actions.map((action) => {
    const live = (channel: 'voice' | 'text') =>
      actionInChannel(action, channel)
        ? needs(action)
        : action.kind === 'end'
          ? 'active_call_only'
          : 'other_channels_only';
    const assignments = (): CapabilityLimit | null => {
      if (action.kind === 'end') return 'active_call_only';
      if (action.channels) return 'other_channels_only';
      if (!setup?.work) return 'no_assignments';
      return (people && assignmentLimit(schema, action, people)) ?? needs(action);
    };
    const where = (
      place: AgentCapability['where'][number]['place'],
      limit: CapabilityLimit | null,
    ) => ({
      place,
      available: !limit,
      ...(limit && { reason: limit }),
    });
    return {
      name: action.name,
      kind: action.kind,
      description: action.description,
      where: [
        where('phone', live('voice')),
        where('whatsapp', live('text')),
        where('assignments', assignments()),
      ],
    };
  });
}
