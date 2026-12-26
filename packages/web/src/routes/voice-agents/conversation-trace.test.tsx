import { RetainerApiError } from '@retainer/sdk';
import type { CustomerConversationDetail, SchemaDescription, Session } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { renderLocalized as render } from '../../test-render.js';
import { conversationSteps, readBrief } from './conversation-steps.js';
import { ConversationTrace } from './conversation-trace.js';

/** A moment in the call, in seconds from its start. */
const at = (seconds: number) =>
  new Date(Date.parse('2026-12-13T08:00:00Z') + seconds * 1000).toISOString();

const call: CustomerConversationDetail = {
  id: 'call-1',
  agent: { id: 'agent-1', name: 'מרפאת השרון' },
  versionId: 'version-1',
  channel: 'voice',
  direction: 'inbound',
  callerNumber: '+972501234567',
  status: 'logged',
  outcome: 'answered',
  goal: null,
  createdAt: at(-2),
  startedAt: at(0),
  endedAt: at(60),
  eventId: 'event-1',
  summary: 'דנה קבעה תור לייעוץ.',
  brief: [
    { record: 'r1', type: 'patient', created: false },
    {
      record: 'r1',
      fields: {
        name: { first: 'דנה', last: 'לוי' },
        stage: 'new',
        nextVisit: 'Sunday 2026-12-20 10:00',
      },
    },
    { date: 'Thursday 2026-12-10 09:30', summary: 'דנה ביקשה לדחות את התור.' },
  ],
  transcript: [
    { role: 'agent', text: 'שלום, מרפאת השרון.', at: at(0), endedAt: at(2) },
    { role: 'customer', text: 'אני רוצה לקבוע תור.', at: at(3), endedAt: at(5) },
    { role: 'agent', text: 'רגע, אני בודקת.', at: at(5.5), endedAt: at(7) },
    { role: 'customer', text: 'טוב, תודה.', at: at(8), endedAt: at(9) },
    { role: 'agent', text: 'יש תור ביום ראשון בעשר.', at: at(15.2), endedAt: at(18) },
  ],
  trace: [
    {
      type: 'handoff',
      id: 'h1',
      at: at(5.6),
      endedAt: at(7.6),
      state: 'completed',
      text: 'לשאול מה השם.',
    },
    {
      type: 'handoff',
      id: 'h2',
      at: at(9.5),
      endedAt: at(14),
      state: 'completed',
      text: 'התור נשמר.',
    },
    {
      type: 'action',
      key: 'a1',
      name: 'book_visit',
      handoff: 'h2',
      at: at(10),
      endedAt: at(13),
      outcome: 'done',
    },
    { type: 'action', key: 'a3', name: 'end_call', handoff: 'h2', at: at(40), outcome: 'done' },
    {
      type: 'action',
      key: 'a2',
      name: 'leave_message',
      at: at(61),
      endedAt: at(62),
      outcome: 'done',
      afterCall: true,
    },
  ],
  actions: [
    {
      key: 'a1',
      name: 'book_visit',
      at: at(10.1),
      input: { patient_name: 'דנה לוי', slot: 's1' },
      result: { outcome: 'done', output: { record: 'r2' } },
    },
    {
      key: 'a2',
      name: 'leave_message',
      at: at(61.1),
      input: { message: 'להתקשר לדנה מחר' },
      result: { outcome: 'done' },
    },
  ],
  usage: null,
};

const patient = {
  nameSingular: 'patient',
  labelSingular: 'Patient',
  class: 'entity',
  fields: [
    { name: 'name', label: 'Full name', type: 'full_name', settings: {} },
    {
      name: 'stage',
      label: 'Stage',
      type: 'select',
      settings: { options: [{ value: 'new', label: 'New patient' }] },
    },
    { name: 'nextVisit', label: 'Next visit', type: 'date_time', settings: {} },
    { name: 'doctor', label: 'Doctor', type: 'member', settings: {} },
  ],
};

async function open(over: Partial<CustomerConversationDetail> = {}, transcriptShown = false) {
  const read = vi.spyOn(api, 'customerConversation').mockResolvedValue({ ...call, ...over });
  show(transcriptShown);
  // Nothing is asked for until someone opens it.
  expect(read).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'What the agent did' }));
  return read;
}

function show(transcriptShown = false) {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <WorkspaceContext.Provider
        value={{
          session: { workspace: { id: 'w1' } } as unknown as Session,
          schema: { objects: [patient] } as unknown as SchemaDescription,
        }}
      >
        <ConversationTrace id="call-1" transcriptShown={transcriptShown} />
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
}

const timeline = () => screen.findByRole('list', { name: 'What happened, in order' });
const rows = async () =>
  within(await timeline())
    .getAllByRole('listitem')
    .map((row) => row.textContent);

afterEach(() => vi.restoreAllMocks());

describe('ConversationTrace', () => {
  it('names the members behind the handles, and those the agent knew', async () => {
    const [step] = conversationSteps({
      ...call,
      transcript: [],
      trace: [],
      actions: [
        {
          ...(call.actions[0] as (typeof call.actions)[number]),
          input: { who: ['m2', 'm1'], note: 'm9' },
          members: { m1: 'Dr Levi', m2: 'Dr Cohen' },
        },
      ],
    }).filter(({ type }) => type === 'action');
    expect(step).toMatchObject({ input: { who: 'Dr Cohen, Dr Levi', note: 'm9' } });

    await open({ brief: [{ record: 'r1', type: 'patient', fields: { doctor: 'Dr Levi' } }] });
    await userEvent.click(await screen.findByRole('button', { name: /knew/ }));
    screen.getByText('Dr Levi');
  });

  it('loads a call when opened and tells it in order, with waits and hand-offs', async () => {
    const read = await open();
    expect(await rows()).toEqual([
      '0:00Agentשלום, מרפאת השרון.',
      '0:03Customerאני רוצה לקבוע תור.',
      '0:05Agentרגע, אני בודקת.',
      '0:05Handed off, no action ran2.0 s',
      '0:08Customerטוב, תודה.',
      '0:096.2 s wait for a reply',
      '0:09Handed off to the backend4.5 s',
      '0:10Book visitDone3.0 s',
      '0:15Agentיש תור ביום ראשון בעשר.',
      '0:40End callDone',
      '1:01Leave messageDoneAfter the call1.0 s',
    ]);
    expect(read).toHaveBeenCalledWith('call-1', expect.anything());
    expect(screen.getByText('רגע, אני בודקת.').getAttribute('dir')).toBe('auto');
    // The event shows the summary itself.
    expect(screen.queryByText(call.summary)).toBeNull();
  });

  it('opens a hand-off and an action to what went in and came back', async () => {
    await open();
    await userEvent.click(await screen.findByRole('button', { name: /no action ran/ }));
    expect(screen.getByText('לשאול מה השם.').getAttribute('dir')).toBe('auto');
    await userEvent.click(screen.getByRole('button', { name: /^Book visit/ }));
    expect(screen.getByText('Patient name')).toBeTruthy();
    expect(screen.getByText('דנה לוי').getAttribute('dir')).toBe('auto');
    expect(screen.getByText('r2')).toBeTruthy();
    // The runtime runs this one itself, so there is nothing to open.
    expect(screen.queryByRole('button', { name: /^End call/ })).toBeNull();
  });

  it('says when the agent chose not to answer a message, and why', async () => {
    await open({
      channel: 'text',
      trace: null,
      actions: [],
      transcript: [
        { role: 'customer', text: 'תודה!', at: at(0), noAnswer: 'She only said thanks' },
        { role: 'customer', text: 'אתם פתוחים מחר?', at: at(60) },
        { role: 'agent', text: 'כן, מתשע.', at: at(65) },
      ],
    });
    expect((await rows()).map((row) => row?.replace(/^[\d:]+( [AP]M)?/, ''))).toEqual([
      'Customerתודה!',
      'No answer needed',
      'Customerאתם פתוחים מחר?',
      'Agentכן, מתשע.',
    ]);
    await userEvent.click(screen.getByRole('button', { name: 'No answer needed' }));
    expect(screen.getByText('She only said thanks')).toBeTruthy();
  });

  it('says an action was saved after the call because the agent only promised it', async () => {
    await open();
    await userEvent.click(await screen.findByRole('button', { name: /^Leave message/ }));
    expect(screen.getByText(/did not save it, so it was saved after the call ended/)).toBeTruthy();
    expect(screen.getByText('להתקשר לדנה מחר')).toBeTruthy();
  });

  it('shows what the agent knew as records and past conversations, not JSON', async () => {
    await open({ goal: 'לאשר את התור של מחר', direction: 'outbound' });
    await userEvent.click(await screen.findByRole('button', { name: 'What it knew at the start' }));
    expect(screen.getByText('לאשר את התור של מחר')).toBeTruthy();
    expect(screen.getByText('Patient')).toBeTruthy();
    expect(screen.getByText('Full name')).toBeTruthy();
    expect(screen.getByText('דנה לוי')).toBeTruthy();
    expect(screen.getByText('New patient')).toBeTruthy();
    // The server already wrote this time in the workspace's zone.
    expect(screen.getByText('Sunday 2026-12-20 10:00')).toBeTruthy();
    expect(screen.getByText('דנה ביקשה לדחות את התור.')).toBeTruthy();
    expect(document.querySelector('pre')).toBeNull();
  });

  it.each([
    [null, 'What the agent knew at the start was not kept.'],
    [[], 'The agent knew nothing about this customer at the start.'],
  ])('says plainly when there is no brief (%j)', async (brief, text) => {
    await open({ brief });
    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /What it knew/ })).toBeNull();
  });

  it('says how a hand-off that did not finish ended', async () => {
    await open({
      trace: [
        { type: 'handoff', id: 'h1', at: at(1), endedAt: at(2), state: 'failed', text: '' },
        { type: 'handoff', id: 'h2', at: at(3), state: 'open', text: '' },
      ],
      transcript: [],
      actions: [],
    });
    expect(await rows()).toEqual([
      '0:01The hand-off failed1.0 s',
      '0:03Handed off, but the call ended first',
    ]);
  });

  it('shows a WhatsApp conversation’s actions between its messages', async () => {
    await open({
      channel: 'text',
      trace: null,
      transcript: [
        { role: 'customer', text: 'אפשר לשנות את התור?', at: at(0) },
        { role: 'agent', text: 'כן, לאיזה יום?', at: at(90) },
      ],
      actions: [
        {
          key: 'm1',
          name: 'moveVisit',
          at: at(30),
          input: { visit: 'r1' },
          result: { outcome: 'refused', reason: 'The time is unavailable. Offer another time.' },
        },
        { key: 'm2', name: 'send_form', at: at(40), input: {}, result: null },
      ],
    });
    const shown = (await rows()).map((row) => row?.replace(/^\d+:\d+(\s?[AP]M)?/, ''));
    expect(shown).toEqual([
      'Customerאפשר לשנות את התור?',
      'Move visitRefused',
      'Send formNo result came back',
      'Agentכן, לאיזה יום?',
    ]);
    expect(
      screen.getByRole('button', { name: 'What it knew before its last message' }),
    ).toBeTruthy();
    expect(screen.queryByText(/were not kept/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /^Move visit/ }));
    expect(screen.getByText('The time is unavailable. Offer another time.')).toBeTruthy();
  });

  it('shows an older call with what it has, and says what was not kept', async () => {
    await open({
      brief: null,
      trace: null,
      transcript: call.transcript.map(({ role, text, at }) => ({ role, text, at })),
    });
    expect(await rows()).toHaveLength(call.transcript.length + call.actions.length);
    expect(screen.queryByText(/wait for a reply/)).toBeNull();
    expect(screen.getByText('Hand-offs and reply times were not kept for this call.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('has the summary when no event shows it, and no empty list when nothing happened', async () => {
    await open({ eventId: null, transcript: [], trace: null, actions: [] });
    expect(await screen.findByText(call.summary)).toBeTruthy();
    expect(screen.getByText('No words or actions were kept for this conversation.')).toBeTruthy();
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('cuts each line to one row when the page already has the full text', async () => {
    await open({}, true);
    expect((await screen.findByText('רגע, אני בודקת.')).className).toContain('truncate');
  });

  it('shows that it is loading, then why it failed, and tries again', async () => {
    let fail = (_: Error) => {};
    const read = vi
      .spyOn(api, 'customerConversation')
      .mockReturnValueOnce(new Promise((_, reject) => (fail = reject)))
      .mockResolvedValueOnce(call);
    show();
    await userEvent.click(screen.getByRole('button', { name: 'What the agent did' }));
    expect(screen.getByText('Loading what the agent did…')).toBeTruthy();
    fail(new RetainerApiError(500, 'internal', 'It broke'));
    expect(await screen.findByText('Couldn’t load what the agent did')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await timeline();
    await waitFor(() => expect(screen.queryByText('Couldn’t load what the agent did')).toBeNull());
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('opens from the keyboard', async () => {
    vi.spyOn(api, 'customerConversation').mockResolvedValue(call);
    show();
    await userEvent.tab();
    const trigger = screen.getByRole('button', { name: 'What the agent did' });
    expect(document.activeElement).toBe(trigger);
    await userEvent.keyboard('{Enter}');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    await timeline();
  });
});

describe('conversationSteps', () => {
  const waits = (transcript: CustomerConversationDetail['transcript']) =>
    conversationSteps({ transcript, trace: [], actions: [] }).flatMap((step) =>
      step.type === 'wait' ? [{ at: step.at, ms: step.ms }] : [],
    );

  it('measures a reply from when the customer stopped, across overlapping lines', () => {
    const customer = {
      role: 'customer',
      text: 'אני מחפשת תור',
      at: at(0),
      endedAt: at(10),
    } as const;
    const murmur = { role: 'agent', text: 'כן', at: at(3), endedAt: at(4) } as const;
    expect(waits([customer, murmur])).toEqual([]);
    expect(waits([customer, murmur, { role: 'agent', text: 'מצאתי', at: at(14) }])).toEqual([
      { at: at(10), ms: 4000 },
    ]);
    // The agent was still talking after the customer stopped: that isn't a wait for a reply.
    expect(
      waits([
        { role: 'agent', text: 'המרפאה פתוחה', at: at(0), endedAt: at(10) },
        { role: 'customer', text: 'אוקיי', at: at(4), endedAt: at(5) },
        { role: 'agent', text: 'עד חמש', at: at(15) },
      ]),
    ).toEqual([]);
  });

  it('counts only the customer’s last line, and only a wait long enough to matter', () => {
    const lines = (reply: number) =>
      [
        { role: 'customer', text: 'שלום', at: at(0), endedAt: at(1) },
        { role: 'customer', text: 'יש שם מישהו?', at: at(6), endedAt: at(7) },
        { role: 'agent', text: 'כן', at: at(reply) },
      ] as CustomerConversationDetail['transcript'];
    expect(waits(lines(9.9))).toEqual([]);
    expect(waits(lines(10))).toEqual([{ at: at(7), ms: 3000 }]);
  });

  it('prefers the result the server kept over what the call had heard by then', () => {
    const steps = conversationSteps({
      transcript: [],
      trace: [{ type: 'action', key: 'a', name: 'book', at: at(0), outcome: 'unknown' }],
      actions: [{ key: 'a', name: 'book', at: at(0), input: {}, result: { outcome: 'done' } }],
    });
    expect(steps).toMatchObject([{ type: 'action', outcome: 'done' }]);
  });
});

describe('readBrief', () => {
  it('joins a record’s entries and keeps what it does not recognise', () => {
    expect(
      readBrief([
        { record: 'r1', type: 'patient', created: true },
        { record: 'r2', type: 'visit', linkedTo: ['r1'] },
        { record: 'r1', fields: { name: 'דנה' } },
        'free text',
      ]),
    ).toEqual({
      records: [
        { handle: 'r1', type: 'patient', created: true, linkedTo: [], fields: { name: 'דנה' } },
        { handle: 'r2', type: 'visit', created: false, linkedTo: ['r1'], fields: {} },
      ],
      past: [],
      other: ['free text'],
    });
  });
});
