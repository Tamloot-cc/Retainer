import { gmailRegistrationId } from '@retainer/extension/gmail-provider';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, type Tx } from '../db/tx.js';
import { admitCaller } from '../extension-runtime/admission.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import { installedTools } from '../extensions/tools.js';
import { toolRole } from '../job-runtime/review.js';
import { workspaceTemplates } from '../job-runtime/whatsapp.js';
import { publishedPages } from '../pages/service.js';
import { workspaceTimeZone } from '../records/relative-date.js';
import { type CompiledSchema, getSchema } from '../schema/compiled.js';
import { readWorkspaceBindings } from '../schema/workspace-bindings.js';
import { availableWhatsAppLines } from '../voice-agents/service.js';
import { jobToolBinding, jobToolGrant, jobToolReady } from './tool-contracts.js';

/** The agents that may place calls, and the workspace's numbers with the agent that answers each. */
async function callers(tx: Tx, workspaceId: string) {
  const agents = await tx<{ agentId: string; name: string; voiceVersionId: string }[]>`
    select a.id as "agentId",a.name,v.id as "voiceVersionId" from voice_agents a
    join voice_agent_versions v on v.workspace_id=a.workspace_id and v.id=a.active_version_id
    where a.workspace_id=${workspaceId} and a.pause_reason is null
      and v.definition->'voice' ? 'outboundGreeting' order by a.name,a.id`;
  const numbers = await tx<{ numberId: string; number: string; answeredBy: string | null }[]>`
    select n.id as "numberId",n.number,a.name as "answeredBy" from customer_numbers n
    left join voice_agent_lines l on l.workspace_id=n.workspace_id and l.number_id=n.id
      and l.detached_at is null
    left join voice_agents a on a.workspace_id=l.workspace_id and a.id=l.agent_id
      and a.pause_reason is distinct from 'archived'
    where n.workspace_id=${workspaceId} and n.provider='twilio' and n.unassigned_at is null
    order by n.number`;
  return { agents, numbers };
}

async function callFollowUpLines(tx: Tx, workspaceId: string, schema: CompiledSchema) {
  const binding = await readWorkspaceBindings(tx, workspaceId);
  if (!binding || !schema.visibleObjectIds.includes(binding.contact.object)) return [];
  const lines = await tx<
    {
      agentId: string;
      voiceVersionId: string;
      lineId: string;
      event: string;
      number: string;
      name: string;
    }[]
  >`select a.id as "agentId",v.id as "voiceVersionId",l.id as "lineId",
    v.definition->>'event' as event,n.number,a.name
    from voice_agent_lines l join customer_numbers n on n.workspace_id=l.workspace_id and n.id=l.number_id
    join voice_agents a on a.workspace_id=l.workspace_id and a.id=l.agent_id
    join voice_agent_versions v on v.workspace_id=a.workspace_id and v.id=a.active_version_id
    where l.workspace_id=${workspaceId} and l.detached_at is null and n.unassigned_at is null
      and n.provider='twilio' and v.definition->'voice' is not null
      and (a.pause_reason is null or a.pause_reason='admin') order by a.name,n.number`;
  return lines.flatMap(({ event, ...line }) => {
    const type = schema.objectsById.get(event) ?? schema.objectsByUniversalId.get(event);
    return type?.isEvent && schema.visibleObjectIds.includes(type.id)
      ? [{ ...line, objectTypeId: type.id, focus: { objectTypeId: binding.contact.object } }]
      : [];
  });
}

export function jobCapabilities(
  sql: Sql,
  caller: Caller,
  options: {
    catalog: RuntimeCatalog;
    model: boolean;
    agent: boolean;
    calls?: boolean;
    inboundCalls?: boolean;
    messages?: boolean;
  },
) {
  return inWorkspace(
    sql,
    caller.workspaceId,
    async (tx) => {
      await admitCaller(tx, caller);
      const schema = await getSchema(tx, caller.workspaceId);
      const [workspace] = await tx<
        { time_zone: string }[]
      >`select ${workspaceTimeZone(tx)} as time_zone`;
      const tools = await installedTools(tx, options.catalog);
      const connections = caller.person
        ? await tx<
            {
              id: string;
              installation_id: string;
              generation: number;
              gmail_compose: boolean;
            }[]
          >`select id,installation_id,generation,coalesce(settings->'gmailCompose'='true'::jsonb,false) as gmail_compose
        from extension_connections where workspace_id=${caller.workspaceId} and owner_id=${caller.person.id}
        and state='active' and health='ok'`
        : [];
      return {
        timeZone: workspace?.time_zone ?? 'UTC',
        objects: [...schema.objectsByName.values()].map((object) => ({
          id: object.id,
          name: object.name,
          event: object.isEvent,
          fields: object.activeFields.map((field) => ({
            key: field.key,
            name: field.name,
            type: field.type,
            settings: field.settings,
          })),
        })),
        member: caller.person ? { id: caller.person.id, name: caller.person.name } : null,
        model: options.model,
        agent: options.agent,
        calendar: true,
        calls: options.calls ? await callers(tx, caller.workspaceId) : null,
        inboundCalls: options.inboundCalls
          ? await callFollowUpLines(tx, caller.workspaceId, schema)
          : null,
        ...(options.messages
          ? {
              messages: {
                numbers: (
                  await availableWhatsAppLines(tx, caller.workspaceId, options.catalog)
                ).map(({ numberId, number, agent }) => ({ numberId, number, agent })),
                templates: (await workspaceTemplates(tx, caller.workspaceId)).map(
                  ({ id, content }) => ({ id, ...content }),
                ),
              },
            }
          : {}),
        pages: await publishedPages(tx, schema),
        tools: tools.filter(jobToolReady).map((tool) => {
          const connection = connections.find(
            (row) =>
              tool.connection === 'member' &&
              row.installation_id === tool.installationId &&
              (tool.registrationId !== gmailRegistrationId ||
                tool.effect !== 'send' ||
                row.gmail_compose),
          );
          return {
            ...jobToolGrant(tool),
            role: toolRole(tool.registrationId, tool.name),
            label: tool.title,
            inputSchema: tool.inputSchema,
            outputSchema: tool.outputSchema,
            account:
              tool.connection === 'workspace' || (connection && caller.person)
                ? jobToolBinding(tool, connection, caller.person?.id)
                : null,
          };
        }),
      };
    },
    caller.person?.id,
  );
}
