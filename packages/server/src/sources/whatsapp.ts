import { WHATSAPP } from '@retainer/extension/whatsapp-provider';
import { type Actor, EVENT_CONTENT_MAX } from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import type { StoredBindingPlan } from '../extension-runtime/bindings.js';
import { requestHash } from '../idempotency.js';
import { storeEventBody } from '../memory/event-bodies.js';
import { logEvent } from '../memory/events.js';
import type { WriteContext } from '../records/write.js';
import type { CompiledSchema } from '../schema/compiled.js';
import type { classify } from './kapso.js';
import { missingEventFields } from './policy.js';

export const channel = 'whatsapp';
export type Connection = {
  id: string;
  workspace_id: string;
  created_by: Actor;
  state:
    | 'verified'
    | 'setup'
    | 'binding'
    | 'active'
    | 'attention'
    | 'cleanup'
    | 'retired'
    | 'disconnected';
  history: boolean;
  expires_at: Date;
  installation_id: string | null;
  extension_generation: number | null;
  callback_id: string | null;
  customer: string | null;
  setup_link: string | null;
  project: string | null;
  phone_id: string | null;
  business: string | null;
  webhook: string | null;
  active_at: Date | null;
  replies: boolean;
  next_scan: Date | null;
  scan: Scan | null;
  cleanup_requested: Date | null;
  cleanup_confirmed: Date | null;
};
export type Scan = {
  boundary?: string;
  head?: string;
  cursor?: string;
  cursors?: string[];
  issue?: 'coverage' | 'stalled' | 'subscription';
  cleanupAfter?: string;
};
type Association = { id: string; person: string; began: Date };
export type Thread = {
  id: string;
  business: string;
  recipient: string;
  person: string;
  period: string;
};
export type Observation = NonNullable<ReturnType<typeof classify>>;

export function whatsappBindings(schema: CompiledSchema, plan: StoredBindingPlan | null) {
  const person = schema.objectsByUniversalId.get('7e87d873-8c93-4786-9a0b-95447310c8d3');
  const destination = plan?.destinations.conversation;
  const personDestination = plan?.destinations.person;
  const conversationId = destination?.objects[0];
  const conversation = conversationId ? schema.objectsByUniversalId.get(conversationId) : undefined;
  const message = destination?.fields.medium?.values.message;
  const medium = conversation?.activeFields.find(
    (f) => f.universalId === destination?.fields.medium?.id,
  );
  if (
    destination?.objects.length !== 1 ||
    !message ||
    personDestination?.objects.length !== 1 ||
    !person ||
    personDestination.objects[0] !== person.state.universalId ||
    !person.activeFields.some(
      (f) => f.type === 'phones' && f.universalId === personDestination.fields.phones?.id,
    ) ||
    person.hidden ||
    person.state.status !== 'active' ||
    !conversation?.isEvent ||
    conversation.hidden ||
    conversation.state.status !== 'active' ||
    medium?.type !== 'select' ||
    !medium.settings.options?.some((o) => o.value === message)
  ) {
    throw new AppError(
      409,
      'whatsapp_binding',
      'Restore the Person phone field and Conversation Message medium to use WhatsApp.',
    );
  }
  return { conversation, medium, message };
}

/** All lifecycle transitions and dispatch hold this lock after the schema lock, if needed. */
export async function lockWhatsApp(tx: Tx, workspace: string) {
  await tx`select pg_advisory_xact_lock(21419, hashtext(${workspace}))`;
}

/** Match the identifier trigger's lock, so competing phone changes cannot commit during dispatch. */
export async function lockWhatsAppPhone(tx: Tx, workspace: string, phone: string) {
  await tx`select pg_advisory_xact_lock(21420, hashtext(${workspace} || ':' || ${phone}))`;
}

export async function currentConnection(tx: Tx, workspace: string) {
  const [row] = await tx<Connection[]>`
    select * from whatsapp_connections where workspace_id=${workspace}
      and state in ('setup','verified','binding','active','attention','cleanup')
    order by (state='cleanup'),created_at desc limit 1`;
  return row;
}

export async function whatsappInstallation(tx: Tx, workspace: string) {
  const [row] = await tx<
    {
      id: string;
      generation: number;
      state: string;
      version: string;
      release_digest: string;
      bindings: StoredBindingPlan | null;
    }[]
  >`select id,generation,state,version,release_digest,bindings
    from extension_installations where workspace_id=${workspace} and registration_id=${WHATSAPP.registration}`;
  return row;
}

export async function disconnectWhatsApp(tx: Tx, workspace: string, installation: string) {
  await lockWhatsApp(tx, workspace);
  await tx`update whatsapp_connections set state='cleanup', replies=false, next_scan=now()
    where installation_id=${installation} and state in ('binding','active','attention')`;
}

async function association(tx: Tx, workspace: string, phone: string) {
  const [row] = await tx<Association[]>`
    select p.id,p.person,p.began from whatsapp_phone_periods p
    where p.workspace_id=${workspace} and p.phone=${phone} and p.ended is null
      and p.person=public.retainer_whatsapp_unique_person(${workspace},${phone})`;
  return row;
}

/** A provider lookup may identify an already dispatched reply by its exact message ID.
 * Keep the attempt distinguishable from an unrelated import even if its original
 * conversation can no longer be written. */
export async function acceptedDispatches(tx: Tx, connection: Connection, messageId?: string) {
  const target = messageId
    ? tx`a.message_id=${messageId}`
    : tx`not exists(select 1 from whatsapp_messages m where m.workspace_id=a.workspace_id
        and m.business=t.business and m.message_id=a.message_id)`;
  return tx<
    {
      message_id: string;
      body: string;
      actor: Actor;
      recipient: string;
      dispatched: Date;
      period: string;
      person: string;
      began: Date | null;
    }[]
  >`
    select a.message_id,a.body,a.actor,a.dispatched,t.recipient,t.period,t.person,
      case when r.id is not null and person.id is not null then p.began end as began
    from whatsapp_attempts a
    join whatsapp_threads t on t.workspace_id=a.workspace_id and t.id=a.thread
    left join whatsapp_phone_periods p on p.workspace_id=t.workspace_id and p.id=t.period
      and p.person=t.person and p.phone=t.recipient and p.began<a.dispatched
      and (p.ended is null or a.dispatched<p.ended)
    left join records r on r.workspace_id=t.workspace_id and r.id=a.conversation and r.deleted_at is null
      and r.merged_into_id is null and r.private_to_user is null
    left join records person on person.workspace_id=t.workspace_id and person.id=t.person
      and person.deleted_at is null and person.merged_into_id is null and person.private_to_user is null
    where a.workspace_id=${connection.workspace_id} and a.generation=${connection.id}
      and a.state in ('accepted','failed') and a.actor->>'type'='user'
      and t.business=${connection.business} and a.message_id is not null and a.dispatched is not null
      and ${target}
    order by a.dispatched,a.request_id`;
}

/** The caller holds the schema lock and fences the final match against CRM changes. */
export async function recordObservation(
  tx: Tx,
  context: WriteContext,
  connection: Connection,
  input: Observation,
  plan: StoredBindingPlan | null,
  options?: { providerAccepted: true; acceptedAssociation?: Association },
) {
  const workspace = context.workspaceId;
  if (
    !connection.business ||
    !connection.active_at ||
    input.source === 'history_sync' ||
    input.time < connection.active_at ||
    input.time > new Date()
  )
    return;
  const [old] = await tx<{ event_id: string; thread: string; origin: string }[]>`
    select m.event_id,m.thread,m.origin from whatsapp_messages m
    join whatsapp_threads t on t.workspace_id=m.workspace_id and t.id=m.thread
    where m.workspace_id=${workspace} and m.business=${connection.business} and m.message_id=${input.id}
    and t.recipient=${input.recipient}`;
  if (old) {
    // Keep the accepted journal entry and record provider time separately once
    // an authenticated outbound lookup or echo confirms it.
    if (
      old.origin === 'accepted' &&
      input.direction === 'outbound' &&
      input.source === 'cloud_api' &&
      !options?.providerAccepted
    ) {
      await tx`update event_bodies set original_date=${input.time}
        where workspace_id=${workspace} and event_id=${old.event_id} and original_date is null`;
      await tx`update whatsapp_messages set origin='cloud_api'
        where workspace_id=${workspace} and business=${connection.business} and message_id=${input.id}`;
    }
    return old.event_id;
  }
  if (!plan?.destinations.conversation?.fields.medium || !plan.destinations.person?.fields.phones)
    return;
  const { conversation, medium, message } = whatsappBindings(context.schema, plan);
  const [dispatch] =
    !options?.providerAccepted && input.direction === 'outbound' && input.source === 'cloud_api'
      ? await acceptedDispatches(tx, connection, input.id)
      : [];
  if (dispatch && (!dispatch.began || input.recipient !== dispatch.recipient)) return;
  const match = dispatch?.began
    ? { id: dispatch.period, person: dispatch.person, began: dispatch.began }
    : (options?.acceptedAssociation ?? (await association(tx, workspace, input.recipient)));
  const occurredAt = dispatch?.dispatched ?? input.time;
  const body = dispatch?.body ?? input.text;
  // Provider timestamps have second precision, so equality at a boundary cannot prove ownership.
  if (!match || occurredAt.getTime() <= Math.floor(match.began.getTime() / 1000) * 1000) return;
  if (!input.opensWindow && !body) return;
  if (missingEventFields(conversation, { [medium.name]: message })) return;
  const [thread] = await tx<{ id: string }[]>`
    insert into whatsapp_threads(workspace_id,business,recipient,period,person)
    values(${workspace},${connection.business},${input.recipient},${match.id},${match.person})
    on conflict(workspace_id,business,period) do update set period=excluded.period returning id`;
  if (!thread) throw new Error('Could not resolve WhatsApp thread');
  if (input.opensWindow) {
    await tx`
      insert into whatsapp_windows(workspace_id,generation,thread,inbound)
      values(${workspace},${connection.id},${thread.id},${input.time})
      on conflict(generation,thread) do update set inbound=greatest(whatsapp_windows.inbound,excluded.inbound)`;
  }
  if (!body || body.length > EVENT_CONTENT_MAX) return;
  const [suppressed] = await tx`select 1 from event_bodies b
    join records r on r.id=b.event_id and r.workspace_id=b.workspace_id
    where b.workspace_id=${workspace} and b.thread_id=${thread.id} and r.deleted_at is not null limit 1`;
  if (suppressed) return;
  const externalId = requestHash({ business: connection.business, message: input.id });
  const [existing] = await tx`select 1 from event_records
    where workspace_id=${workspace} and channel=${channel} and external_id=${externalId}`;
  if (existing) return;
  const event = await logEvent(
    tx,
    dispatch ? { ...context, actor: dispatch.actor, person: undefined } : context,
    {
      type: conversation.name,
      channel,
      externalId,
      occurredAt: occurredAt.toISOString(),
      title: 'WhatsApp conversation',
      fields: { [medium.name]: message },
      participants: [{ recordId: match.person }],
      about: [],
    },
    { resolveHandles: false },
  );
  if (!event.created) return;
  await storeEventBody(tx, workspace, {
    eventId: event.id,
    threadId: thread.id,
    occurredAt,
    originalDate: dispatch ? input.time : undefined,
    body,
  });
  await tx`
    insert into whatsapp_messages(workspace_id,business,message_id,event_id,thread,direction,origin,occurred_at)
    values(${workspace},${connection.business},${input.id},${event.id},${thread.id},
      ${input.direction},${options?.providerAccepted ? 'accepted' : input.source},${occurredAt})`;
  return event.id;
}

export async function consentState(tx: Tx, workspace: string, thread: Thread) {
  const [row] = await tx<{ thread: string; affirmative: boolean; given_at: Date; began: Date }[]>`
    select c.thread,c.affirmative,c.given_at,p.began from whatsapp_consent c
    join whatsapp_phone_periods p on p.workspace_id=c.workspace_id and p.id=${thread.period}
    where c.workspace_id=${workspace} and c.business=${thread.business} and c.recipient=${thread.recipient}
    order by c.recorded_at desc,c.id desc limit 1`;
  if (!row) return 'needed';
  if (!row.affirmative) return 'withdrawn';
  if (row.thread !== thread.id || row.given_at < row.began) return 'needed';
  return 'opted_in';
}

export async function isCurrentAssociation(tx: Tx, workspace: string, thread: Thread) {
  return (await association(tx, workspace, thread.recipient))?.id === thread.period;
}

export async function recordFailure(tx: Tx, connection: Connection, id: string, code?: number) {
  await tx`insert into whatsapp_failures(workspace_id,generation,message_id,error_code)
    values(${connection.workspace_id},${connection.id},${id},${code ?? null})
    on conflict(generation,message_id) do update set error_code=case
      when excluded.error_code=131047 then 131047
      else coalesce(whatsapp_failures.error_code,excluded.error_code) end`;
  const [attempt] = await tx<{ thread: string; dispatched: Date; error_code: number | null }[]>`
    update whatsapp_attempts a set state='failed',
      next_check=case when exists(select 1 from whatsapp_messages m where m.workspace_id=a.workspace_id
        and m.business=${connection.business} and m.message_id=a.message_id) then null else a.next_check end,
      error_code=f.error_code
    from whatsapp_failures f where a.workspace_id=${connection.workspace_id}
    and a.generation=${connection.id} and a.message_id=${id}
    and f.generation=a.generation and f.message_id=a.message_id
    returning a.thread,a.dispatched,a.error_code`;
  if (attempt?.error_code === 131047)
    await closeWindow(tx, connection, attempt.thread, attempt.dispatched);
}

export async function closeWindow(
  tx: Tx,
  connection: Connection,
  thread: string,
  dispatched: Date,
) {
  await tx`insert into whatsapp_windows(workspace_id,generation,thread,cutoff)
    values(${connection.workspace_id},${connection.id},${thread},${dispatched})
    on conflict(generation,thread) do update set cutoff=greatest(whatsapp_windows.cutoff,excluded.cutoff)`;
}
