import { type Actor, WHATSAPP_TEMPLATE_CHANNEL } from '@retainer/shared';
import { ChangeCollector } from '../changes/collect.js';
import type { Tx } from '../db/tx.js';
import { withoutPageAddresses } from '../page-address.js';
import { getSchema } from '../schema/compiled.js';
import { logEvent, mediumFields } from './events.js';

export async function logWhatsAppEvent(
  tx: Tx,
  workspace: string,
  actor: Actor,
  send: {
    id: string;
    eventType: string;
    focus: string | null;
    summary: string;
    recordId: string;
    to: string;
    at: Date;
  },
) {
  const schema = await getSchema(tx, workspace);
  const event = schema.objectsById.get(send.eventType);
  if (!event?.isEvent || event.state.status !== 'active') return null;
  const changes = await ChangeCollector.forOutboundEvent(tx, workspace, schema);
  const records = await tx<{ original: string; live: string }[]>`
    select source.id as original, live.id as live from records source
    join records live on live.workspace_id=source.workspace_id and live.id=coalesce(source.merged_into_id,source.id)
    where source.workspace_id=${workspace}
      and source.id=any(${send.focus ? [send.recordId, send.focus] : [send.recordId]}::uuid[])
      and live.deleted_at is null and live.private_to_user is null
      and live.object_type_id=any(${schema.entityTypeIds}::uuid[])`;
  const contact = records.find(({ original }) => original === send.recordId)?.live;
  const about = records.find(({ original }) => original === send.focus)?.live;
  const { id } = await logEvent(
    tx,
    {
      workspaceId: workspace,
      actor,
      schema,
      changes,
      confidenceThreshold: 0.5,
    },
    {
      type: event.name,
      channel: WHATSAPP_TEMPLATE_CHANNEL,
      externalId: send.id,
      title: 'WhatsApp message',
      summary: withoutPageAddresses(send.summary),
      occurredAt: send.at.toISOString(),
      fields: mediumFields(event, 'message'),
      participants: [{ handle: send.to, recordId: contact, role: 'customer' }],
      about: about ? [about] : [],
    },
    { resolveHandles: false },
  );
  return id;
}
