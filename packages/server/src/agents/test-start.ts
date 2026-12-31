import { randomUUID } from 'node:crypto';
import type {
  AgentDefinition,
  AgentTestIncoming,
  AgentTrigger,
  TestAgentInput,
} from '@retainer/shared';
import type { DeliveryKind, JobInput, JobTest, Json } from '../assignment-runtime/types.js';
import { jsonValue, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { requestHash } from '../idempotency.js';
import { normalizeEmail } from '../records/derive.js';
import { matchEmails } from '../records/participant-matches.js';
import { getSchema } from '../schema/compiled.js';
import type { Address } from './addresses.js';
import { definitionMailbox } from './definition.js';
import type { Mailboxes } from './mail.js';
import { recordMatches } from './rules.js';
import { triggerEvent, triggerWork } from './triggers.js';
import { agentNumber, personTargets } from './whatsapp.js';

/**
 * What a test starts from (agents-rebuild-step-4 §5.1): a sample turned into
 * the events a live start would have brought the run. The trigger is the one in
 * the definition, since a draft has no rows of its own. Nothing here is
 * delivered to anybody, and no address or thread is taken.
 */

export type TestStart = {
  goal: string;
  instructions?: string | undefined;
  record: string | null;
  test: JobTest;
  events: { kind: DeliveryKind; payload: JobInput }[];
};
/** Why the trigger would not have fired for this sample. */
export type NotMatched = { code: NotMatchedCode; message: string };

const NOT_MATCHED = {
  record_type_mismatch: 'Use the ID of a record of the type this trigger watches in about.',
  value_mismatch:
    'The record does not have the value the trigger waits for. Test with a record as it is after the change.',
  filter_mismatch:
    'Read the trigger filter on this version and choose a record matching all its conditions after the change.',
};
type NotMatchedCode = keyof typeof NOT_MATCHED;
export const notMatched = (code: string): NotMatched => ({
  code: code as NotMatchedCode,
  message: NOT_MATCHED[code as NotMatchedCode] ?? 'The trigger would not have fired.',
});

const invalid = (message: string, details?: Record<string, unknown>) =>
  new AppError(422, 'invalid_input', message, details);

type Sampled = {
  tx: Tx;
  workspaceId: string;
  definition: AgentDefinition;
  mailboxes: Mailboxes;
  /** Whoever asks for the test, as an assignment is told. */
  by: Record<string, Json>;
  now: Date;
};

export async function sampleStart(
  scope: Sampled,
  input: TestAgentInput,
): Promise<TestStart | NotMatched> {
  const { versionId: _version, idempotencyKey: _key, ...asked } = input;
  const sample = jsonValue(asked) as JobInput;
  if (input.incoming) return incomingStart(scope, input.incoming, sample);
  if (input.trigger !== undefined) return triggerStart(scope, input.trigger, input.about, sample);
  const { goal, instructions, about } = input;
  if (goal === undefined) throw new Error('a test needs a sample');
  return {
    goal,
    instructions,
    record: about ?? null,
    test: { sample },
    events: [
      {
        kind: 'start',
        payload: jsonValue({
          goal,
          ...(instructions && { instructions }),
          by: scope.by,
        }) as JobInput,
      },
    ],
  };
}

const names = (triggers: readonly AgentTrigger[]) =>
  triggers.length ? triggers.map(({ name }) => name).join(', ') : 'none';

/** A `start` of the trigger, which has no row yet: only its name means something. */
const startOf = (
  trigger: AgentTrigger,
  now: Date,
  more: { record?: string | null; eventId?: string | undefined; said?: JobInput },
) => ({
  kind: 'start' as const,
  payload: triggerEvent({
    trigger: { id: randomUUID(), name: trigger.name, action: trigger },
    at: now,
    ...more,
  }),
});

async function triggerStart(
  { tx, workspaceId, definition, now }: Sampled,
  name: string,
  about: string | undefined,
  sample: JobInput,
): Promise<TestStart | NotMatched> {
  const triggers = definition.triggers ?? [];
  const trigger = triggers.find((candidate) => candidate.name === name);
  if (!trigger)
    throw invalid(`This version has no trigger named ${name}. It has: ${names(triggers)}.`);
  const { on } = trigger;
  if (on.kind !== 'record_change' && on.kind !== 'schedule')
    throw invalid(
      `${name} answers what comes in. Test it with incoming: {channel: "${on.kind}", …} instead.`,
    );
  const watched = on.kind === 'record_change' ? on : on.records;
  if (watched && !about)
    throw invalid(
      on.kind === 'schedule'
        ? `${name} goes over records. Give about: one of them.`
        : `${name} is about a record. Give about: the record that changed.`,
    );
  if (!watched && about) throw invalid(`${name} is not about a record. Leave about out.`);
  if (watched && about) {
    const [record] = await tx<{ type: string; data: Record<string, unknown> }[]>`
      select object_type_id as type,data from records
      where workspace_id=${workspaceId} and id=${about}`;
    if (record?.type !== watched.objectTypeId) return notMatched('record_type_mismatch');
    if (
      on.kind === 'record_change' &&
      on.fieldKey &&
      on.enteredValue !== undefined &&
      requestHash(record.data[on.fieldKey] ?? null) !== requestHash(on.enteredValue)
    )
      return notMatched('value_mismatch');
    const matches = await recordMatches(
      tx,
      workspaceId,
      await getSchema(tx, workspaceId),
      watched.objectTypeId,
      watched.filter,
      about,
    );
    if (!matches) return notMatched('filter_mismatch');
  }
  return {
    ...triggerWork(trigger),
    record: about ?? null,
    test: { sample, trigger: name },
    events: [startOf(trigger, now, { record: about ?? null })],
  };
}

/** The trigger that answers the channel, or the goal the sample brings instead. */
function answering(definition: AgentDefinition, incoming: AgentTestIncoming) {
  const { channel, goal } = incoming;
  const all = definition.triggers ?? [];
  const those = all.filter(({ on }) => on.kind === channel);
  if (incoming.trigger !== undefined) {
    const named = those.find(({ name }) => name === incoming.trigger);
    if (!named)
      throw invalid(
        all.some(({ name }) => name === incoming.trigger)
          ? `${incoming.trigger} does not answer ${channel}. Those that do: ${names(those)}.`
          : `This version has no trigger named ${incoming.trigger}. Those that answer ${channel}: ${names(those)}.`,
      );
    if (goal !== undefined) throw invalid(`${named.name} has its own goal. Leave goal out.`);
    return { trigger: named };
  }
  if (those.length > 1)
    throw invalid(`Several triggers answer ${channel}. Name one in trigger: ${names(those)}.`);
  const [only] = those;
  if (only) {
    if (goal !== undefined) throw invalid(`${only.name} has its own goal. Leave goal out.`);
    return { trigger: only };
  }
  if (goal === undefined)
    throw invalid(`No trigger of this version answers ${channel}. Give goal: what to do with it.`);
  return { goal };
}

async function incomingStart(
  scope: Sampled,
  incoming: AgentTestIncoming,
  sample: JobInput,
): Promise<TestStart> {
  const { definition, now, by } = scope;
  if (!definition.channels[incoming.channel])
    throw invalid(`This version has no ${incoming.channel} channel, so nothing comes in on it.`);
  const answer = answering(definition, incoming);
  const { trigger } = answer;
  const work = trigger ? triggerWork(trigger) : { goal: answer.goal as string };
  const byHand = { kind: 'start' as const, payload: jsonValue({ ...work, by }) as JobInput };
  const named = trigger && { trigger: trigger.name };

  if (incoming.channel === 'email') {
    const { eventId, record, email } = await sampledEmail(scope, incoming);
    return {
      ...work,
      record,
      test: { sample, ...named, ...(email && { email }) },
      events: trigger
        ? [startOf(trigger, now, { record, eventId })]
        : [byHand, { kind: 'message', payload: { eventId } }],
    };
  }

  const { tx, workspaceId } = scope;
  const { channel } = incoming;
  const from = incoming.from as string;
  const numberId = definition.channels[channel]?.numberId as string;
  const number = await agentNumber(tx, workspaceId, numberId);
  if (!number || (channel === 'whatsapp' && !number.whatsapp))
    throw invalid(
      `The number of this version’s ${channel} channel is not available in this workspace any more.`,
    );
  const { records, targets } = await personTargets(tx, workspaceId, from);
  // About the person only when exactly one record has the number.
  const [match, another] = records;
  const record = (!another && match?.id) || null;
  const address = (on: Address['channel']): Address => ({
    channel: on,
    numberId,
    number: number.number,
    person: from,
  });
  const other = channel === 'phone' ? 'whatsapp' : 'phone';
  const test: JobTest = {
    sample,
    ...named,
    // As on a live start, the person's other channel on the same number goes with it.
    addresses: [
      address(channel),
      ...(definition.channels[other]?.numberId === numberId ? [address(other)] : []),
    ],
    ...(channel === 'whatsapp' && { wroteAt: now.toISOString() }),
  };
  if (channel === 'whatsapp') {
    const said = {
      channel,
      messageId: `test-${randomUUID()}`,
      from,
      text: incoming.text as string,
      records,
      targets,
    };
    return {
      ...work,
      record,
      test,
      events: trigger
        ? [startOf(trigger, now, { record, said: jsonValue(said) as JobInput })]
        : [byHand, { kind: 'message', payload: jsonValue(said) as JobInput }],
    };
  }
  const turns = incoming.turns ?? [];
  const at = (turn: number) =>
    new Date(+now - (turns.length - turn) * SECONDS_PER_TURN * 1000).toISOString();
  const callId = randomUUID();
  const call = {
    channel,
    callId,
    actionId: null,
    direction: 'inbound',
    from,
    to: number.number,
    outcome: 'answered',
    reason: null,
    startedAt: at(0),
    endedAt: now.toISOString(),
    summary: null,
    transcript: turns.map((turn, index) => ({ ...turn, at: at(index) })),
    truncated: false,
    actions: [],
    eventId: null,
  };
  const started = trigger
    ? startOf(trigger, now, {
        record,
        said: jsonValue({ callId, from, records, targets }) as JobInput,
      })
    : byHand;
  return {
    ...work,
    record,
    test,
    events: [started, { kind: 'call', payload: jsonValue(call) as JobInput }],
  };
}

/** Only so that the lines of a made-up call have times in their order. */
const SECONDS_PER_TURN = 5;

async function sampledEmail(
  { tx, workspaceId, definition, mailboxes }: Sampled,
  incoming: AgentTestIncoming,
): Promise<{ eventId: string; record: string | null; email?: NonNullable<JobTest['email']> }> {
  const found = await definitionMailbox(tx, workspaceId, mailboxes, definition);
  if (!found?.mailbox) throw invalid('The mailbox of this version is not available any more.');
  if (incoming.eventId !== undefined) {
    const received = await found.adapter.received(
      tx,
      workspaceId,
      found.mailbox.account,
      incoming.eventId,
    );
    if (!received)
      throw invalid(
        'eventId must be an email this agent’s mailbox received. Find one with search, or give from, subject and text.',
        { eventId: incoming.eventId },
      );
    return { eventId: incoming.eventId, record: received.record };
  }
  const from = normalizeEmail(incoming.from as string);
  const people = await matchEmails(tx, workspaceId, await getSchema(tx, workspaceId), [from]);
  const [only, another] = people.get(from)?.live ?? [];
  const eventId = randomUUID();
  return {
    eventId,
    record: (!another && only) || null,
    email: {
      eventId,
      from,
      subject: incoming.subject as string,
      text: incoming.text as string,
    },
  };
}
