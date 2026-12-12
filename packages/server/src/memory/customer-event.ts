import {
  type Actor,
  type CustomerAgentDefinition,
  type CustomerFinish,
  EVENT_CONTENT_MAX,
} from '@retainer/shared';
import { ChangeCollector } from '../changes/collect.js';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { readOnlyFieldsFor } from '../extension-runtime/owned-fields.js';
import { type CallForJobs, deliverJobCall } from '../job-runtime/calls.js';
import { configuredNotesField, readNotesSettings } from '../recordings/notes-settings.js';
import { getSchema } from '../schema/compiled.js';
import { readWorkspaceBindings } from '../schema/workspace-bindings.js';
import { storeEventBody } from './event-bodies.js';
import { CUSTOMER_AGENT_CHANNEL, logEvent, mediumFields } from './events.js';

export type CustomerEventRow = CallForJobs & {
  agent_id: string | null;
  version_id: string | null;
  called_record_id: string | null;
  preview_by: Actor | null;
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
  const cannotLog = async () => {
    await tx`update customer_conversations set status = 'log_failed'
      where id = ${row.id} and status = 'ended'`;
    await tx`update customer_agents set pause_reason = 'schema_changed', updated_at = now()
      where id = ${row.agent_id} and active_version_id = ${row.version_id} and pause_reason is null`;
    await deliverJobCall(tx, row, { ...finish, eventId: null });
    return null;
  };
  if (!object?.isEvent || object.state.status !== 'active') {
    return cannotLog();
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
  // A job chose whom to call, so that person is the participant, and its focus is linked too.
  const [call] =
    row.direction === 'outbound'
      ? await tx<{ called: string | null; focus: string | null }[]>`select
          (select id from records where workspace_id=${workspace} and id=${row.called_record_id}
            and deleted_at is null and merged_into_id is null and private_to_user is null) as called,
          (select r.id from jobs j join records r on r.workspace_id=j.workspace_id and r.id=j.focus_record_id
            where j.workspace_id=${workspace} and j.id=${row.job_id} and r.deleted_at is null
              and r.private_to_user is null and r.object_type_id=any(${schema.entityTypeIds}::uuid[])) as focus`
      : [];
  const about = [
    ...new Set([...touched.map(({ id }) => id), ...(call?.focus ? [call.focus] : [])]),
  ];
  const participant = (row.scope ?? []).filter(({ matched, id }) => matched && about.includes(id));
  const recordId = call?.called ?? (participant.length === 1 ? participant[0]?.id : undefined);
  const occurredAt = row.started_at ?? row.created_at;
  const medium = row.channel === 'voice' ? 'call' : 'message';
  const fields = mediumFields(object, medium);
  const write = (on: Tx) =>
    logEvent(
      on,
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
  let id: string;
  try {
    ({ id } =
      row.direction === 'outbound'
        ? await tx.savepoint((savepoint) => write(savepoint as unknown as Tx))
        : await write(tx));
  } catch (error) {
    // The type changed under it, such as a new required field. A job waits for this call's
    // result, so it hears the outcome with no event. Other calls are tried again later.
    if (row.direction !== 'outbound' || !(error instanceof AppError) || error.status >= 500)
      throw error;
    return cannotLog();
  }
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
  await deliverJobCall(tx, row, { ...finish, eventId: id });
  return id;
}
