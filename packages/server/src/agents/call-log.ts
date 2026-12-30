import type { Actor, CustomerOutcome } from '@retainer/shared';
import { ChangeCollector } from '../changes/collect.js';
import type { Tx } from '../db/tx.js';
import { transcriptText } from '../memory/customer-event.js';
import { storeEventBody } from '../memory/event-bodies.js';
import { logEvent, mediumFields } from '../memory/events.js';
import { withoutPageAddresses } from '../page-address.js';
import { matchPeople } from '../records/phone-matches.js';
import { getSchema } from '../schema/compiled.js';
import type { AgentCallRow } from './call-view.js';
import { conversationType } from './definition.js';

/** An agent's call on the timeline, with what was said (agents-rebuild-step-3 §6.5). */

const CHANNEL = 'phone-agent';

const UNANSWERED: Partial<Record<CustomerOutcome, string>> = {
  missed: 'Nobody answered the call.',
  no_answer: 'No answer.',
  busy: 'The line was busy.',
  voicemail: 'A mailbox answered.',
  canceled: 'The call was stopped.',
  failed: 'The call failed.',
};

/** The caller holds the call, and no assignment yet. Null when the workspace logs no conversations. */
export async function logCall(tx: Tx, row: AgentCallRow): Promise<string | null> {
  const ws = row.workspace_id;
  const type = await conversationType(tx, ws);
  if (!type || !row.finish || !row.outcome) return null;
  const schema = await getSchema(tx, ws);
  const [agent] = await tx<{ name: string }[]>`select name from job_plan_versions
    where workspace_id=${ws} and id=${row.plan_version_id}`;
  const actor: Actor = row.job_id
    ? { type: 'agent', id: row.job_id, name: agent?.name ?? 'Agent' }
    : { type: 'system', id: 'agents', name: 'Agents' };
  const phone = row.caller_number;
  const people = phone ? ((await matchPeople(tx, ws, schema, [phone])).get(phone) ?? []) : [];
  const person = people.length === 1 ? people[0] : undefined;
  const name = person?.label ?? phone ?? 'someone who hides their number';
  const { summary, transcript } = row.finish;
  const occurredAt = row.started_at ?? row.created_at;
  const { id } = await logEvent(
    tx,
    {
      workspaceId: ws,
      actor,
      schema,
      changes: await ChangeCollector.forOutboundEvent(tx, ws, schema),
      confidenceThreshold: 0.5,
    },
    {
      type: type.name,
      channel: CHANNEL,
      externalId: row.id,
      title: `${row.direction === 'inbound' ? 'Call from' : 'Call to'} ${name}`.slice(0, 200),
      summary: summary || UNANSWERED[row.outcome] || 'A phone call.',
      occurredAt: occurredAt.toISOString(),
      fields: mediumFields(type, 'call'),
      participants: phone
        ? [{ handle: phone, ...(person && { recordId: person.id }), role: 'customer' }]
        : [],
      about: [],
    },
    { resolveHandles: false },
  );
  if (transcript.length)
    await storeEventBody(tx, ws, {
      eventId: id,
      threadId: null,
      occurredAt,
      body: withoutPageAddresses(transcriptText(transcript)),
    });
  return id;
}
