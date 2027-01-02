import { RetainerApiError } from '@retainer/sdk';
import type { EventDetails, ObjectView, SchemaDescription, Session } from '@retainer/shared';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { renderLocalized as render } from '../../test-render.js';
import { AddAbout, EventDetailsView, ViaLabel } from './event-details.js';

const conversation = {
  nameSingular: 'conversation',
  class: 'event',
  fields: [{ name: 'deal', label: 'Deal' }],
} as unknown as ObjectView;
const company = {
  nameSingular: 'company',
  class: 'entity',
  fields: [{ name: 'people', label: 'People' }],
} as unknown as ObjectView;
// Person → Employer points at a company and rolls its events up to it.
const person = {
  nameSingular: 'person',
  class: 'entity',
  fields: [
    {
      name: 'company',
      label: 'Employer',
      type: 'relation',
      settings: { targetObject: 'company', rollUpEvents: true },
    },
  ],
} as unknown as ObjectView;

function renderIn(
  children: ReactNode,
  source: Record<string, unknown> = {},
  extra: ObjectView[] = [],
) {
  const workspace = {
    session: {
      workspace: { id: 'w1' },
      actor: { type: 'user', id: 'member' },
      scopes: ['write'],
    } as unknown as Session,
    schema: { objects: [conversation, company, person, ...extra] } as unknown as SchemaDescription,
  };
  // Without a references map, record labels are fetched per link; answer them without a server.
  vi.spyOn(api, 'record').mockResolvedValue({ id: 'r', label: 'Dana Levi', ...source } as never);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceContext.Provider value={workspace}>{children}</WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
}

// Links need a router; plain anchors are enough to find them by name.
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
}));

afterEach(() => vi.restoreAllMocks());

describe('ViaLabel', () => {
  it('names how the event is attached, using field labels', () => {
    renderIn(
      <>
        <ViaLabel via={{ kind: 'participant' }} />
        <ViaLabel via={{ kind: 'about' }} />
        <ViaLabel via={{ kind: 'field', field: 'deal' }} eventObject={conversation} />
        <ViaLabel via={{ kind: 'field', field: 'renamedAway' }} eventObject={conversation} />
      </>,
    );
    expect(screen.getByText('Participant')).toBeTruthy();
    expect(screen.getByText('About')).toBeTruthy();
    expect(screen.getByText('Via field \u2068Deal\u2069')).toBeTruthy();
    expect(screen.getByText('Via field \u2068renamedAway\u2069')).toBeTruthy();
  });

  it('reads a rollup as a sentence linking the record it came from, not a badge', async () => {
    renderIn(
      <ViaLabel via={{ kind: 'rollup', field: 'company', record: 'p1' }} recordObject={company} />,
      { object: 'person' },
    );
    expect(await screen.findByRole('link', { name: 'Dana Levi' })).toBeTruthy();
    const sentence = screen.getByText('Rolled up via \u2068Employer\u2069 of');
    // Unlike direct attachments, no badge.
    expect(sentence.closest('.border')).toBeNull();
    expect(api.record).toHaveBeenCalledWith('p1', [], expect.anything());
  });

  it('names a rollup from the page’s references without fetching the source', () => {
    renderIn(
      <ViaLabel
        via={{ kind: 'rollup', field: 'company', record: 'p1' }}
        recordObject={company}
        references={{ p1: { id: 'p1', object: 'person', label: 'Dana Levi' } }}
      />,
    );
    expect(screen.getByText('Rolled up via \u2068Employer\u2069 of')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Dana Levi' })).toBeTruthy();
    expect(api.record).not.toHaveBeenCalled();
  });

  it('names the field from the source’s object, not by guessing from its name', () => {
    // Two owning `company` relations point at companies: a guess would give up.
    const vendor = {
      nameSingular: 'vendor',
      class: 'entity',
      fields: [
        {
          name: 'company',
          label: 'Parent',
          type: 'relation',
          settings: { targetObject: 'company' },
        },
      ],
    } as unknown as ObjectView;
    renderIn(
      <ViaLabel
        via={{ kind: 'rollup', field: 'company', record: 'v1' }}
        recordObject={company}
        references={{ v1: { id: 'v1', object: 'vendor', label: 'Supplier' } }}
      />,
      {},
      [vendor],
    );
    expect(screen.getByText('Rolled up via \u2068Parent\u2069 of')).toBeTruthy();
  });

  it('guesses the field and shows the source unavailable when the map lacks it', () => {
    renderIn(
      <ViaLabel
        via={{ kind: 'rollup', field: 'company', record: 'gone' }}
        recordObject={company}
        references={{}}
      />,
    );
    expect(screen.getByText('Rolled up via \u2068Employer\u2069 of')).toBeTruthy();
    expect(screen.getByText('Unavailable record')).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
    expect(api.record).not.toHaveBeenCalled();
  });

  it('without a references map, guesses the source field until the source record loads', async () => {
    renderIn(
      <>
        <ViaLabel via={{ kind: 'rollup', field: 'company', record: 'p1' }} recordObject={company} />
        <ViaLabel via={{ kind: 'rollup', field: 'gone', record: 'p2' }} recordObject={company} />
      </>,
    );
    expect(screen.getByText('Rolled up via \u2068Employer\u2069 of')).toBeTruthy();
    // A field the schema no longer has keeps its API name.
    expect(screen.getByText('Rolled up via \u2068gone\u2069 of')).toBeTruthy();
    await vi.waitFor(() =>
      expect(screen.getAllByRole('link', { name: 'Dana Levi' })).toHaveLength(2),
    );
  });
});

const event: EventDetails = {
  occurredAt: '2026-10-20T10:00:00.000Z',
  channel: null,
  externalId: null,
  title: 'Renewal call',
  summary: null,
  participants: {
    matched: [{ id: 'l1', handle: 'dana@acme.test', role: 'host', recordId: 'p1' }],
    unmatched: [{ id: 'l2', handle: '+15550100', role: null, reason: 'phone_only' }],
  },
  about: [],
};

/** An imported event read through a query, so a refresh shows its new state. */
function FetchedEvent({ isCurrent }: { isCurrent: () => boolean }) {
  const { data } = useQuery({
    queryKey: ['w1', 'event', 'e1'],
    queryFn: async () => ({
      ...event,
      source: {
        sourceItemId: 's1',
        revisionId: 'v1',
        current: isCurrent(),
        previousEventId: null,
      },
    }),
  });
  return data ? <EventDetailsView id="e1" event={data} editable /> : null;
}

describe('EventDetailsView', () => {
  it("shows an event's full text literally and appends further parts in order", async () => {
    const first = {
      id: 'mail-1',
      occurredAt: event.occurredAt,
      originalDate: null,
      text: '<b>First message</b>',
    };
    const second = { ...first, id: 'mail-2', text: 'Second message' };
    vi.spyOn(api, 'eventContent').mockImplementation(async (_id, after) =>
      after ? { parts: [second], nextAfter: null } : { parts: [first], nextAfter: first.id },
    );
    renderIn(
      <EventDetailsView id="e1" event={{ ...event, channel: 'gmail', content: true }} editable />,
    );
    const body = await screen.findByText('<b>First message</b>');
    expect(body.querySelector('b')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('Second message')).toBeTruthy();
    const list = body.closest('ol');
    expect([...(list?.querySelectorAll('li p') ?? [])].map((part) => part.textContent)).toEqual([
      first.text,
      second.text,
    ]);
  });
  it('links a record to the current version of an imported event, full text or not', async () => {
    vi.spyOn(api, 'eventContent').mockResolvedValue({ parts: [], nextAfter: null });
    vi.spyOn(api, 'search').mockResolvedValue({
      records: [{ id: 'c1', object: 'company', label: 'Acme', match: 'text' }],
      facts: [],
      events: [],
    });
    const add = vi.spyOn(api, 'addEventLinks').mockResolvedValue({} as never);
    renderIn(
      <EventDetailsView
        id="e1"
        event={{
          ...event,
          content: true,
          source: { sourceItemId: 's1', revisionId: 'v2', current: true, previousEventId: null },
        }}
        editable
      />,
    );
    expect(screen.getByRole('button', { name: 'Add participant…' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Add record…' }));
    await userEvent.type(screen.getByLabelText('Find a record'), 'ac');
    await userEvent.click(await screen.findByText('Acme'));
    expect(add).toHaveBeenCalledWith('e1', { about: ['c1'] });
  });
  it('hides the controls when an import replaced the event while it was open', async () => {
    let current = true;
    vi.spyOn(api, 'removeParticipant').mockImplementation(async () => {
      current = false;
      throw new RetainerApiError(409, 'source_superseded', 'replaced', { currentEventId: 'e2' });
    });
    renderIn(<FetchedEvent isCurrent={() => current} />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Remove \u2068+15550100\u2069' }),
    );
    expect(await screen.findByText(/A newer version replaced this one/)).toBeTruthy();
    expect(screen.getByText(/This changed since you opened it/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add record…' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull();
  });
  it('explains superseded provider evidence and keeps its participants immutable', async () => {
    renderIn(
      <EventDetailsView
        id="e1"
        event={{
          ...event,
          source: { sourceItemId: 's1', revisionId: 'v1', current: false, previousEventId: null },
        }}
        editable
      />,
    );
    expect(screen.getByText(/A newer version replaced this one/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add participant…' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull();
  });
  it('shows unmatched reasons and a missing identity, read-only without write access', async () => {
    renderIn(<EventDetailsView id="e1" event={event} editable={false} />);
    expect(screen.getByText('Phone only')).toBeTruthy();
    expect(screen.getAllByText('None')).toHaveLength(2);
    expect(await screen.findByRole('link', { name: 'Dana Levi' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add participant…' })).toBeNull();
  });

  it('still shows an about link to an event from before C4, and lets it be removed', async () => {
    const remove = vi.spyOn(api, 'removeAbout').mockResolvedValue({} as never);
    renderIn(<EventDetailsView id="e1" event={{ ...event, about: ['e9'] }} editable />);
    expect(screen.queryByText('Not about any record')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Remove \u2068about record\u2069' }));
    expect(remove).toHaveBeenCalledWith('e1', 'e9');
  });

  it('removes a participant by its link ID', async () => {
    const remove = vi.spyOn(api, 'removeParticipant').mockResolvedValue({} as never);
    renderIn(<EventDetailsView id="e1" event={event} editable />);
    await userEvent.click(screen.getByRole('button', { name: 'Remove \u2068+15550100\u2069' }));
    expect(remove).toHaveBeenCalledWith('e1', 'l2');
  });

  it('offers what a voice agent did, loaded from its conversation when opened', async () => {
    const read = vi.spyOn(api, 'customerConversation').mockReturnValue(new Promise(() => {}));
    const conversation = {
      id: 'call-1',
      outcome: 'answered',
      channel: 'voice',
      actions: [],
    } as unknown as NonNullable<EventDetails['conversation']>;
    renderIn(<EventDetailsView id="e1" event={{ ...event, conversation }} editable />);
    expect(read).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'What the agent did' }));
    expect(read).toHaveBeenCalledWith('call-1', expect.anything());
  });

  it('adds a participant by handle and role', async () => {
    const add = vi.spyOn(api, 'addEventLinks').mockResolvedValue({} as never);
    renderIn(<EventDetailsView id="e1" event={event} editable />);
    await userEvent.click(screen.getByRole('button', { name: 'Add participant…' }));
    await userEvent.type(screen.getByLabelText('Participant email or phone'), 'avi@acme.test');
    await userEvent.type(screen.getByLabelText('Participant role'), 'guest');
    await userEvent.click(screen.getByRole('button', { name: 'Add participant' }));
    expect(add).toHaveBeenCalledWith('e1', {
      participants: [{ handle: 'avi@acme.test', role: 'guest' }],
    });
  });
});

describe('AddAbout', () => {
  it('offers entities only, never an event (C4)', async () => {
    vi.spyOn(api, 'search').mockResolvedValue({
      records: [{ id: 'c1', object: 'company', label: 'Acme', match: 'text' }],
      facts: [],
      events: [
        {
          id: 'e1',
          type: 'conversation',
          occurredAt: '',
          title: 'Kickoff',
          summary: null,
          records: [],
        },
        {
          id: 'e0',
          type: 'conversation',
          occurredAt: '',
          title: 'This one',
          summary: null,
          records: [],
        },
      ],
    });
    const onAdd = vi.fn(async () => true);
    renderIn(<AddAbout busy={false} exclude={['e0']} onAdd={onAdd} />);
    await userEvent.click(screen.getByRole('button', { name: 'Add record…' }));
    await userEvent.type(screen.getByLabelText('Find a record'), 'ki');
    await userEvent.click(await screen.findByText('Acme'));
    expect(onAdd).toHaveBeenCalledWith('c1');
    expect(screen.queryByText('Kickoff')).toBeNull();
    expect(screen.queryByText('This one')).toBeNull();
  });
});
