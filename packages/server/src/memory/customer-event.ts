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
import { getSchema } from '../schema/compiled.js';
import { readWorkspaceBindings } from '../schema/workspace-bindings.js';
import { storeEventBody } from './event-bodies.js';
import { CUSTOMER_AGENT_CHANNEL, logEvent, mediumFields } from './events.js';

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
  scope: { matched: boolean; id: string; createdContact?: true }[] | null;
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
  // Merges flatten the chain to the surviving record. Follow that link for
  // the finished event only, without changing the conversation's scope.
  const touched = await tx<{ original_id: string; id: string }[]>`
    select distinct source.id as original_id, r.id from customer_action_calls a
      cross join lateral jsonb_array_elements_text(a.touched_records) t(id)
      join records source on source.id = t.id::uuid and source.workspace_id = a.workspace_id
      join records r on r.id = coalesce(source.merged_into_id, source.id)
        and r.workspace_id = source.workspace_id
    where a.conversation_id = ${row.id} and r.deleted_at is null and r.object_type_id = any(${schema.entityTypeIds}::uuid[])
    order by r.id, source.id limit 200`;
  const about = [...new Set(touched.map(({ id }) => id))];
  const survivors = new Map(touched.map(({ original_id, id }) => [original_id, id]));
  const matched = new Set<string>();
  const createdContacts = new Set<string>();
  for (const entry of row.scope ?? []) {
    const id = survivors.get(entry.id);
    if (!id) continue;
    if (entry.matched) matched.add(id);
    if (entry.createdContact) createdContacts.add(id);
  }
  const participants = matched.size ? matched : createdContacts;
  const recordId = participants.size === 1 ? participants.values().next().value : undefined;
  const occurredAt = row.started_at ?? row.created_at;
  const medium = row.channel === 'voice' ? 'call' : 'message';
  const fields = mediumFields(object, medium);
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
      participants:
        row.caller_number || recordId
          ? [{ handle: row.caller_number ?? undefined, recordId, role: 'customer' }]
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
