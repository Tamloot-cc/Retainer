import {
  type Actor,
  type CustomerAgentDefinition,
  type CustomerFinish,
  EVENT_CONTENT_MAX,
} from '@retainer/shared';
import { ChangeCollector } from '../changes/collect.js';
import type { Tx } from '../db/tx.js';
import { readOnlyFieldsFor } from '../extension-runtime/owned-fields.js';
import { configuredNotesField, readNotesSettings } from '../recordings/notes-settings.js';
import { normalizeFieldValue } from '../records/values.js';
import { getSchema } from '../schema/compiled.js';
import { readWorkspaceBindings } from '../schema/workspace-bindings.js';
import { storeEventBody } from './event-bodies.js';
import { CUSTOMER_AGENT_CHANNEL, logEvent } from './events.js';

export type CustomerEventRow = {
  id: string;
  workspace_id: string;
  agent_id: string | null;
  version_id: string | null;
  caller_number: string | null;
  preview_by: Actor | null;
  channel: 'voice' | 'text';
  started_at: Date | null;
  created_at: Date;
  finish: CustomerFinish | null;
  scope: { matched: boolean; id: string }[] | null;
};

export function transcriptText(transcript: CustomerFinish['transcript']) {
  return transcript.map(({ at, role, text }) => `${at} ${role}: ${text}`).join('\n');
}

export async function logCustomerEvent(
  tx: Tx,
  row: CustomerEventRow,
  definition: CustomerAgentDefinition,
  actor: Actor,
  bodyOverride?: string,
  skipBody = false,
) {
  const finish = row.finish;
  if (!finish || row.preview_by) return null;
  const workspace = row.workspace_id;
  const schema = await getSchema(tx, workspace);
  const object =
    schema.objectsByUniversalId.get(definition.event) ?? schema.objectsById.get(definition.event);
  if (!object?.isEvent || object.state.status !== 'active') {
    await tx`update customer_conversations set status = 'log_failed'
      where id = ${row.id} and status = 'ended'`;
    await tx`update customer_agents set pause_reason = 'schema_changed', updated_at = now()
      where id = ${row.agent_id} and active_version_id = ${row.version_id} and pause_reason is null`;
    return null;
  }
  const changes = await ChangeCollector.forCaller(
    tx,
    { workspaceId: workspace, actor, scopes: ['write'] },
    schema,
  );
  const touched = await tx<{ id: string }[]>`
    select distinct r.id from customer_action_calls a
      cross join lateral jsonb_array_elements_text(a.touched_records) t(id)
      join records r on r.id = t.id::uuid and r.workspace_id = a.workspace_id
    where a.conversation_id = ${row.id} and r.deleted_at is null and r.object_type_id = any(${schema.entityTypeIds}::uuid[])
    order by r.id limit 200`;
  const about = touched.map(({ id }) => id);
  const participant = (row.scope ?? []).filter(({ matched, id }) => matched && about.includes(id));
  const recordId = participant.length === 1 ? participant[0]?.id : undefined;
  const occurredAt = row.started_at ?? row.created_at;
  const medium = row.channel === 'voice' ? 'call' : 'message';
  const fields: Record<string, unknown> = {};
  const mediumField = object.fieldsByName.get('medium');
  if (mediumField) {
    try {
      fields.medium = normalizeFieldValue(mediumField, medium);
    } catch {
      // Other event types may use a different classification for medium.
    }
  }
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
      type: object.name,
      channel: CUSTOMER_AGENT_CHANNEL,
      externalId: row.id,
      title: definition.name,
      summary: finish.summary,
      occurredAt: occurredAt.toISOString(),
      fields,
      participants: row.caller_number
        ? [{ handle: row.caller_number, recordId, role: 'customer' }]
        : [],
      about,
    },
    { resolveHandles: false },
  );
  const body = skipBody
    ? ''
    : (bodyOverride ?? transcriptText(finish.transcript)).slice(0, EVENT_CONTENT_MAX);
  if (body) await storeEventBody(tx, workspace, { eventId: id, threadId: null, occurredAt, body });
  const [recording] = await tx`select id from recordings
    where id = ${row.id} and source = 'call' and event_id is null for update`;
  if (recording) {
    const [settings, bindings, readOnly] = await Promise.all([
      readNotesSettings(tx),
      readWorkspaceBindings(tx, workspace),
      readOnlyFieldsFor(tx, { workspaceId: workspace }),
    ]);
    const field = configuredNotesField(schema, settings, object.id, bindings, readOnly);
    await tx`update recordings set notes_field_id=${field?.id ?? null}
      where id=${row.id} and source='call'`;
  }
  await tx`update customer_conversations set status = 'logged', event_id = ${id} where id = ${row.id} and status = 'ended'`;
  return id;
}
