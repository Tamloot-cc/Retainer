import { gmailRegistrationId } from '@retainer/extension/gmail-provider';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { inWorkspace } from '../db/tx.js';
import { admitCaller } from '../extension-runtime/admission.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import { installedTools } from '../extensions/tools.js';
import { getSchema } from '../schema/compiled.js';
import { jobToolGrant, jobToolReady } from './tool-contracts.js';

export function jobCapabilities(
  sql: Sql,
  caller: Caller,
  options: { catalog: RuntimeCatalog; model: boolean; agent: boolean },
) {
  return inWorkspace(
    sql,
    caller.workspaceId,
    async (tx) => {
      await admitCaller(tx, caller);
      const schema = await getSchema(tx, caller.workspaceId);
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
            label: tool.title,
            inputSchema: tool.inputSchema,
            outputSchema: tool.outputSchema,
            account:
              connection && caller.person
                ? {
                    provider:
                      tool.registrationId === gmailRegistrationId ? 'gmail' : tool.registrationId,
                    installationId: tool.installationId,
                    registrationId: tool.registrationId,
                    connectionId: connection.id,
                    ownerId: caller.person.id,
                    generation: connection.generation,
                    releaseDigest: tool.releaseDigest,
                  }
                : null,
          };
        }),
      };
    },
    caller.person?.id,
  );
}
