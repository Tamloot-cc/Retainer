import { type Actor, type CustomerOutcome, cutText, EVENT_CONTENT_MAX } from '@retainer/shared';
import { ChangeCollector } from '../changes/collect.js';
import type { Tx } from '../db/tx.js';
import { log } from '../log.js';
import { placeCallNotes, transcriptText } from '../memory/call-notes.js';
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

/** Who a call's records are from: the assignment, under its agent's name. */
export const callActor = (
  { assignment_id }: Pick<AgentCallRow, 'assignment_id'>,
  name = 'Agent',
): Actor =>
  assignment_id
    ? { type: 'agent', id: assignment_id, name }
    : { type: 'system', id: 'agents', name: 'Agents' };

/**
 * The caller holds the call, and no assignment yet. Null when the workspace logs
 * no conversations, or when it could not be logged: the call ends all the same.
 */
export async function logCall(tx: Tx, row: AgentCallRow): Promise<string | null> {
  const ws = row.workspace_id;
  const type = await conversationType(tx, ws);
  if (!type || !row.finish || !row.outcome) return null;
  const { outcome } = row;
  const schema = await getSchema(tx, ws);
  const [agent] = await tx<{ name: string }[]>`select name from agent_versions
    where workspace_id=${ws} and id=${row.agent_version_id}`;
  const actor = callActor(row, agent?.name);
  const phone = row.caller_number;
  const people = phone ? ((await matchPeople(tx, ws, schema, [phone])).get(phone) ?? []) : [];
  const person = people.length === 1 ? people[0] : undefined;
  const name = person?.label ?? phone ?? 'someone who hides their number';
  const { summary, transcript } = row.finish;
  const occurredAt = row.started_at ?? row.created_at;
  const changes = await ChangeCollector.forOutboundEvent(tx, ws, schema);
  const write = async (tx: Tx) => {
    const { id } = await logEvent(
      tx,
      { workspaceId: ws, actor, schema, changes, confidenceThreshold: 0.5 },
      {
        type: type.name,
        channel: CHANNEL,
        externalId: row.id,
        title: cutText(`${row.direction === 'inbound' ? 'Call from' : 'Call to'} ${name}`, 200),
        summary: summary || UNANSWERED[outcome] || 'A phone call.',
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
        body: cutText(withoutPageAddresses(transcriptText(transcript)), EVENT_CONTENT_MAX),
      });
    await placeCallNotes(tx, ws, row.id, schema, type.id);
    return id;
  };
  return tx
    .savepoint((sp) => write(sp as unknown as Tx))
    .catch((error: unknown) => {
      log.warn('Could not log a call on the timeline.', { call: row.id, error: String(error) });
      return null;
    });
}
