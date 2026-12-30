import {
  type Actor,
  type CustomerFinish,
  EVENT_CONTENT_MAX,
  type VoiceAgentDefinition,
} from '@retainer/shared';
import { ChangeCollector } from '../changes/collect.js';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { readOnlyFieldsFor } from '../extension-runtime/owned-fields.js';
import { type CallForJobs, deliverJobCall, deliverToAssignments } from '../job-runtime/calls.js';
import { withoutPageAddresses } from '../page-address.js';
import { configuredNotesField, readNotesSettings } from '../recordings/notes-settings.js';
import type { WriteContext } from '../records/write.js';
import { type CompiledSchema, getSchema } from '../schema/compiled.js';
import { readWorkspaceBindings } from '../schema/workspace-bindings.js';
import { storeEventBody } from './event-bodies.js';
import { logEvent, mediumFields, VOICE_AGENT_CHANNEL } from './events.js';
import { planRemember, rememberFact } from './facts.js';

export type CustomerEventRow = CallForJobs & {
  agent_id: string | null;
  version_id: string | null;
  called_record_id: string | null;
  preview_by: Actor | null;
  started_at: Date | null;
  created_at: Date;
  finish: CustomerFinish | null;
  scope: { matched: boolean; id: string; createdContact?: true }[] | null;
};

export function transcriptText(transcript: CustomerFinish['transcript']) {
  return transcript.map(({ at, role, text }) => `${at} ${role}: ${text}`).join('\n');
}

/**
 * Saves what the agent chose to remember, once, citing the conversation when it
 * has an event. A record merged since holds the fact under the one it became,
 * and one that is gone holds nothing.
 */
async function saveFacts(
  tx: Tx,
  row: CustomerEventRow,
  definition: VoiceAgentDefinition,
  context: Omit<WriteContext, 'changes'>,
  source: string | null,
) {
  const names = definition.actions.flatMap(({ kind, name }) => (kind === 'remember' ? [name] : []));
  if (!names.length) return;
  const facts = await tx<{ key: string; text: string; record: string }[]>`
    select a.key, a.input->>'text' as text, r.id as record from customer_action_calls a
      join records source on source.workspace_id = a.workspace_id
        and source.id = (a.touched_records->>0)::uuid
      join records r on r.workspace_id = source.workspace_id
        and r.id = coalesce(source.merged_into_id, source.id)
    where a.workspace_id = ${row.workspace_id} and a.conversation_id = ${row.id}
      and a.name = any(${names}::text[]) and a.result->>'outcome' = 'done'
      and a.result->'output'->>'fact' is null
      and r.deleted_at is null and r.private_to_user is null
    order by r.id, a.created_at, a.key for update of a`;
  if (!facts.length) return;
  const changes = await ChangeCollector.forCaller(
    tx,
    { workspaceId: row.workspace_id, actor: context.actor, scopes: ['write'] },
    context.schema,
  );
  const write = { ...context, changes };
  for (const { key, text, record } of facts) {
    const input = { text: text.trim(), ...(source && { source }) };
    const plan = await planRemember(tx, write, record, input);
    const { fact } = await rememberFact(tx, write, plan, input);
    await tx`update customer_action_calls
      set result = result || ${tx.json({ output: { fact: fact.id } })}
      where workspace_id = ${row.workspace_id} and conversation_id = ${row.id} and key = ${key}`;
  }
}

/** The field the notes of a call's recording go to, kept as its event is logged. */
export async function placeCallNotes(
  tx: Tx,
  workspaceId: string,
  callId: string,
  schema: CompiledSchema,
  eventTypeId: string,
) {
  const [recording] = await tx`select id from recordings
    where id = ${callId} and source = 'call' and event_id is null for update`;
  if (!recording) return;
  const [settings, readOnly, bindings] = await Promise.all([
    readNotesSettings(tx),
    readOnlyFieldsFor(tx, { workspaceId }),
    readWorkspaceBindings(tx, workspaceId),
  ]);
  const field = configuredNotesField(schema, settings, eventTypeId, bindings, readOnly);
  await tx`update recordings set notes_field_id=${field?.id ?? null}
    where id=${callId} and source='call'`;
}

export async function logCustomerEvent(
  tx: Tx,
  row: CustomerEventRow,
  definition: VoiceAgentDefinition,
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
  const context = { workspaceId: workspace, actor, schema, confidenceThreshold: 0.5 };
  const cannotLog = async () => {
    await saveFacts(tx, row, definition, context, null);
    await tx`update customer_conversations set status = 'log_failed'
      where id = ${row.id} and status = 'ended'`;
    await tx`update voice_agents set pause_reason = 'schema_changed', updated_at = now()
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
  // A job chose whom to call, so that person is the participant, and its focus is linked too.
  const [call] =
    row.direction === 'outbound'
      ? await tx<{ called: string | null; focus: string | null }[]>`select
          (select r.id from records source join records r on r.workspace_id=source.workspace_id
              and r.id=coalesce(source.merged_into_id,source.id)
            where source.workspace_id=${workspace} and source.id=${row.called_record_id}
              and r.deleted_at is null and r.private_to_user is null) as called,
          (select r.id from jobs j join records source on source.workspace_id=j.workspace_id and source.id=j.focus_record_id
              join records r on r.workspace_id=source.workspace_id and r.id=coalesce(source.merged_into_id,source.id)
            where j.workspace_id=${workspace} and j.id=${row.job_id} and r.deleted_at is null
              and r.private_to_user is null and r.object_type_id=any(${schema.entityTypeIds}::uuid[])) as focus`
      : [];
  const about = [
    ...new Set([...touched.map(({ id }) => id), ...(call?.focus ? [call.focus] : [])]),
  ];
  const survivors = new Map(touched.map(({ original_id, id }) => [original_id, id]));
  const matched = new Set<string>();
  const createdContacts = new Set<string>();
  for (const entry of row.scope ?? []) {
    const id = survivors.get(entry.id);
    if (!id) continue;
    if (entry.matched) matched.add(id);
    if (entry.createdContact) createdContacts.add(id);
  }
  // One contact holds the number, so it took part even if no action touched it.
  // When several do, only an action shows which one it was.
  const bindings = await readWorkspaceBindings(tx, workspace);
  const contacts =
    bindings && row.direction === 'inbound'
      ? await tx<{ id: string }[]>`select distinct r.id from records source
          join records r on r.workspace_id = source.workspace_id
            and r.id = coalesce(source.merged_into_id, source.id)
          where source.workspace_id = ${workspace} and r.deleted_at is null
            and r.object_type_id = ${bindings.contact.object}
            and r.object_type_id = any(${schema.entityTypeIds}::uuid[])
            and source.id = any(${(row.scope ?? []).flatMap(({ id, matched }) => (matched ? [id] : []))}::uuid[])`
      : [];
  const only = (ids: string[]) => (ids.length === 1 ? ids[0] : undefined);
  const participants = matched.size ? matched : createdContacts;
  const recordId = call?.called ?? only(contacts.map(({ id }) => id)) ?? only([...participants]);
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
        channel: VOICE_AGENT_CHANNEL,
        externalId: row.id,
        title: definition.name,
        summary: withoutPageAddresses(finish.summary),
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
  await saveFacts(tx, row, definition, context, id);
  const body = skipBody
    ? ''
    : (bodyOverride ?? transcriptText(finish.transcript)).slice(0, EVENT_CONTENT_MAX);
  if (body) await storeEventBody(tx, workspace, { eventId: id, threadId: null, occurredAt, body });
  await placeCallNotes(tx, workspace, row.id, schema, object.id);
  // Save the identity of the resolved link, so linking an unresolved caller later
  // or replacing the participant cannot create eligibility for an old call.
  await tx`update customer_conversations set status = 'logged', event_id = ${id},
    customer_participant_link_id = (
      select (array_agg(l.id))[1] from event_links l join records r
        on r.workspace_id=l.workspace_id and r.id=l.record_id
      where l.workspace_id=${workspace} and l.event_id=${id} and l.link='participant'
        and l.role='customer' and l.private_to_user is null and r.private_to_user is null
        and r.deleted_at is null and ${recordId ?? null}::uuid=r.id
      having count(*)=1
    )
    where id = ${row.id} and status = 'ended'`;
  if (await deliverJobCall(tx, row, { ...finish, eventId: id })) changes.settleEventForJobs(id);
  if (finish.outcome !== 'missed')
    await deliverToAssignments(tx, row, row.scope?.map((entry) => entry.id) ?? [], id);
  return id;
}
