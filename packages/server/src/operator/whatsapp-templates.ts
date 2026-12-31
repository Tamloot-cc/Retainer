import { type WhatsAppTemplateContent, whatsappTemplateSid } from '@retainer/shared';
import { lockWorkspaceTemplates } from '../assignment-runtime/whatsapp.js';
import type { WhatsAppProvider } from '../channel-runtime/whatsapp-provider.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, jsonValue } from '../db/tx.js';
import { getWorkspace } from '../db/workspaces.js';
import { AppError } from '../errors.js';
import { requestHash } from '../idempotency.js';
import { OPERATOR } from './actor.js';

export async function changeWhatsAppTemplate(
  sql: Sql,
  workspace: string,
  change: { add: string; provider: Pick<WhatsAppProvider, 'lookup'> } | { remove: string },
) {
  const { id } = await getWorkspace(sql, workspace);
  const parsed = whatsappTemplateSid.safeParse('add' in change ? change.add : change.remove);
  if (!parsed.success)
    throw new AppError(400, 'invalid_request', 'Give a Twilio Content SID (HX…).');
  const sid = parsed.data;
  const content =
    'add' in change
      ? await change.provider.lookup(sid).catch(() => {
          throw new AppError(
            422,
            'whatsapp_template_unavailable',
            'Twilio could not confirm a supported template approved as Utility.',
          );
        })
      : null;
  return inWorkspace(sql, id, async (tx) => {
    await lockWorkspaceTemplates(tx, id, true);
    if (!content) {
      const [removed] =
        await tx`delete from whatsapp_templates where workspace_id=${id} and sid=${sid}
        returning id, sid`;
      return { workspace: id, sid, changed: !!removed, template: removed?.id ?? null };
    }
    const [prior] = await tx<{ id: string; content: WhatsAppTemplateContent }[]>`select id, content
      from whatsapp_templates where workspace_id=${id} and sid=${sid}`;
    if (prior && requestHash(prior.content) !== requestHash(content))
      throw new AppError(
        409,
        'whatsapp_template_changed',
        'Remove the changed template before registering it again.',
      );
    const [saved] = prior
      ? [prior]
      : await tx`insert into whatsapp_templates(workspace_id,sid,content,created_by)
      values(${id},${sid},${tx.json(jsonValue(content))},${tx.json(OPERATOR)}) returning id`;
    return { workspace: id, sid, changed: !prior, template: saved?.id ?? null };
  });
}

export async function listWhatsAppTemplates(sql: Sql, workspace?: string) {
  const id = workspace ? (await getWorkspace(sql, workspace)).id : null;
  return sql<{ id: string; sid: string; workspace: string; content: WhatsAppTemplateContent }[]>`
    select t.id,t.sid,w.slug as workspace,t.content from whatsapp_templates t
    join workspaces w on w.id=t.workspace_id
    ${id ? sql`where t.workspace_id=${id}` : sql``}
    order by w.slug,t.content->>'name',t.id`;
}
