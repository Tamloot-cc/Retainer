import type { AccessItem, WhatsAppTemplateContent } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import type { JobGrantCeiling } from './types.js';

export type RegisteredTemplate = {
  id: string;
  sid: string;
  content: WhatsAppTemplateContent;
};

export async function lockWorkspaceTemplates(tx: Tx, workspace: string, write = false) {
  if (write) await tx`select pg_advisory_xact_lock(21440,hashtext(${workspace}))`;
  else await tx`select pg_advisory_xact_lock_shared(21440,hashtext(${workspace}))`;
}

export function workspaceTemplates(tx: Tx, workspace: string, ids?: readonly string[]) {
  return tx<RegisteredTemplate[]>`select id, sid, content from whatsapp_templates
    where workspace_id=${workspace} ${ids ? tx`and id=any(${[...ids]}::uuid[])` : tx``}
    order by content->>'name',id`;
}

export type WhatsAppLine = { numberId: string; number: string; agent: string; version: string };

export function whatsappLines(
  tx: Tx,
  workspace: string,
  { numberId, agentId, lockAgent }: { numberId?: string; agentId?: string; lockAgent?: true } = {},
) {
  return tx<WhatsAppLine[]>`select n.id as "numberId", n.number, a.name as agent,
    a.active_version_id as version
    from customer_numbers n join voice_agent_lines l on l.workspace_id=n.workspace_id and l.number_id=n.id
    join voice_agents a on a.workspace_id=l.workspace_id and a.id=l.agent_id
    where n.workspace_id=${workspace} and n.provider='twilio' and n.whatsapp
      and n.unassigned_at is null and l.detached_at is null and a.pause_reason is null
      and a.active_version_id is not null
      ${numberId ? tx`and n.id=${numberId}` : tx``}
      ${agentId ? tx`and a.id=${agentId}` : tx``} order by n.number
      ${lockAgent ? tx`for share of a` : tx``}`;
}

export async function jobWhatsAppAccess(
  tx: Tx,
  workspace: string,
  grant: JobGrantCeiling,
): Promise<AccessItem[] | undefined> {
  if (!grant.messages) return undefined;
  const { numberId, templates } = grant.messages;
  const [[line], registered] = await Promise.all([
    whatsappLines(tx, workspace, { numberId }),
    workspaceTemplates(tx, workspace, templates),
  ]);
  const sender = line ? `${line.number} (${line.agent})` : 'an unavailable sender';
  return [
    {
      kind: 'whatsapp_sender',
      numberId,
      number: line?.number ?? null,
      agentName: line?.agent ?? null,
      text: `Send WhatsApp messages from ${sender}`,
    },
    ...templates.map((id): AccessItem => {
      const template = registered.find((row) => row.id === id)?.content;
      if (!template)
        return {
          kind: 'whatsapp_template',
          templateId: id,
          name: null,
          language: null,
          body: null,
          variables: [],
          buttons: [],
          text: 'Unavailable WhatsApp template',
        };
      const { name, language, header, body, footer, variables, buttons } = template;
      return {
        kind: 'whatsapp_template',
        templateId: id,
        ...template,
        text: [
          `${name} (${language})`,
          header,
          body,
          footer,
          variables.length
            ? `Placeholders: ${variables.map((key) => `{{${key}}}`).join(', ')}`
            : '',
          ...buttons.map((button) =>
            button.type === 'url'
              ? `${button.text} → ${button.url}`
              : button.type === 'phone'
                ? `${button.text} → ${button.phone}`
                : `Quick reply: ${button.text}`,
          ),
        ]
          .filter(Boolean)
          .join('\n'),
      };
    }),
  ];
}
