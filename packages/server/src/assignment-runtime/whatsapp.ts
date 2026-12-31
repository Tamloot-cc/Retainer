import type { WhatsAppTemplateContent } from '@retainer/shared';
import type { Tx } from '../db/tx.js';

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
