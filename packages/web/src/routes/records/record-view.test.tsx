import { RetainerApiError } from '@retainer/sdk';
import type {
  FieldView,
  ObjectView,
  PresentedRecord,
  SchemaDescription,
  Session,
} from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { isolatedName, renderLocalized as render } from '../../test-render.js';
import { pointsAt } from './record-memory.js';
import { recordSummary } from './record-summary.js';
import {
  FieldProperty,
  InlineEditor,
  polymorphicLinksTo,
  RecordView,
  sameValue,
} from './record-view.js';

// Links need a router; plain anchors are enough to find them by name.
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
}));

const stage: FieldView = {
  type: 'select',
  name: 'stage',
  label: 'Stage',
  description: null,
  settings: {
    options: [
      { value: 'new', label: 'New' },
      { value: 'ready', label: 'Ready' },
      { value: 'won', label: 'Won' },
    ],
  },
  isNullable: true,
  isUnique: false,
  isFilterable: true,
  isSearchable: false,
  readOnly: false,
  owner: 'workspace',
  isProtected: false,
};
const record = {
  id: 'r1',
  updatedAt: '2026-11-03T12:00:00.000Z',
  fields: { stage: 'new' },
} as unknown as PresentedRecord;

function renderEditor(onDone = vi.fn(), field = stage, shown = record) {
  const workspace = {
    session: { workspace: { id: 'w1' } } as unknown as Session,
    schema: {
      objects: [{ nameSingular: 'person', labelPlural: 'People', fields: [] }],
    } as unknown as SchemaDescription,
  };
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceContext.Provider value={workspace}>
        <InlineEditor record={shown} field={field} onDone={onDone} />
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
}

afterEach(() => vi.restoreAllMocks());

describe('InlineEditor', () => {
  it('ignores picks while a save is in flight, so what shows is what was written', async () => {
    let finish: (value: unknown) => void = () => {};
    const patch = vi
      .spyOn(api, 'patchRecord')
      .mockReturnValue(new Promise((resolve) => (finish = resolve)) as never);
    const onDone = vi.fn();
    renderEditor(onDone);
    await userEvent.click(screen.getByRole('option', { name: 'Ready' }));
    await userEvent.click(screen.getByRole('option', { name: 'Won' }));
    expect(patch).toHaveBeenCalledOnce();
    expect(patch.mock.calls[0]?.[1]).toMatchObject({ values: { stage: 'ready' } });
    expect(screen.getByRole('option', { name: 'Ready' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(screen.getByRole('option', { name: 'Won' }).getAttribute('aria-selected')).toBe('false');
    finish({ fields: { stage: 'applied' } });
    await vi.waitFor(() => expect(onDone).toHaveBeenCalled());
  });
  it('closes without writing when the pick is the current value', async () => {
    const patch = vi.spyOn(api, 'patchRecord');
    const onDone = vi.fn();
    renderEditor(onDone);
    await userEvent.click(screen.getByRole('option', { name: 'New' }));
    expect(patch).not.toHaveBeenCalled();
    expect(onDone).toHaveBeenCalledOnce();
  });
});

describe('FieldProperty', () => {
  function saving() {
    let finish: (value: unknown) => void = () => {};
    vi.spyOn(api, 'patchRecord').mockReturnValue(
      new Promise((resolve) => (finish = resolve)) as never,
    );
    const workspace = {
      session: { workspace: { id: 'w1' } } as unknown as Session,
      schema: { objects: [] } as unknown as SchemaDescription,
    };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <WorkspaceContext.Provider value={workspace}>
          <input aria-label="Search" />
          <FieldProperty record={record} field={stage} editable onHistory={vi.fn()} />
        </WorkspaceContext.Provider>
      </QueryClientProvider>,
    );
    return () => finish({ fields: { stage: 'applied' } });
  }
  const pencil = () => screen.findByRole('button', { name: /^Edit .*Stage/ });

  it('leaves focus where a click put it while the save was in flight', async () => {
    const finish = saving();
    await userEvent.click(await pencil());
    await userEvent.click(screen.getByRole('option', { name: 'Ready' }));
    await userEvent.click(screen.getByRole('textbox', { name: 'Search' }));
    finish();
    await pencil();
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Search' }));
  });

  it('gives focus back to the pencil after a save nobody clicked away from', async () => {
    const finish = saving();
    await userEvent.click(await pencil());
    await userEvent.click(screen.getByRole('option', { name: 'Ready' }));
    finish();
    const button = await pencil();
    await vi.waitFor(() => expect(document.activeElement).toBe(button));
  });
});

describe('InlineEditor on a many-to-many set', () => {
  const A = '10000000-0000-4000-8000-00000000000a',
    B = '10000000-0000-4000-8000-00000000000b',
    C = '10000000-0000-4000-8000-00000000000c',
    D = '10000000-0000-4000-8000-00000000000d';
  const contacts: FieldView = {
    ...stage,
    type: 'relation',
    name: 'contacts',
    label: 'Contacts',
    settings: {
      targetObject: 'person',
      inverseField: 'deals',
      relationCardinality: 'many_to_many',
    },
  };
  const deal = {
    id: 'd1',
    updatedAt: '2026-11-03T12:00:00.000Z',
    fields: { contacts: [B, D] },
    relationReferences: {
      [B]: { id: B, object: 'person', label: 'Bea' },
      [D]: { id: D, object: 'person', label: 'Dee' },
    },
  } as unknown as PresentedRecord;
  const people = () =>
    vi.spyOn(api, 'queryRecords').mockResolvedValue({
      records: [
        { id: A, label: 'Avi' },
        { id: B, label: 'Bea' },
        { id: C, label: 'Cal' },
      ],
      nextCursor: null,
    } as never);
  const selected = (name: string) =>
    screen.getByRole('option', { name }).getAttribute('aria-selected');

  it('adds and removes members, then saves the whole set in ID order when the list is left', async () => {
    people();
    const patch = vi
      .spyOn(api, 'patchRecord')
      .mockResolvedValue({ fields: { contacts: 'applied' } } as never);
    const onDone = vi.fn();
    renderEditor(onDone, contacts, deal);
    await screen.findByRole('option', { name: 'Avi' });
    // A member the search didn't return stays listed, named from the record's references.
    expect(selected('Dee')).toBe('true');
    expect(selected('Bea')).toBe('true');
    expect(selected('Avi')).toBe('false');
    await userEvent.click(screen.getByRole('option', { name: 'Cal' }));
    await userEvent.click(screen.getByRole('option', { name: 'Avi' }));
    await userEvent.click(screen.getByRole('option', { name: 'Bea' }));
    // Picks don't write; leaving the list does.
    expect(patch).not.toHaveBeenCalled();
    expect([selected('Avi'), selected('Bea'), selected('Cal')]).toEqual(['true', 'false', 'true']);
    screen.getByRole('combobox', { name: 'Contacts' }).focus();
    await userEvent.keyboard('{Control>}{Enter}{/Control}');
    expect(patch).toHaveBeenCalledOnce();
    expect(patch.mock.calls[0]?.[1]).toEqual({
      values: { contacts: [A, C, D] },
      expectedUpdatedAt: deal.updatedAt,
    });
    await vi.waitFor(() => expect(onDone).toHaveBeenCalled());
  });

  it('keeps the draft beside a retry when the record changed meanwhile', async () => {
    people();
    vi.spyOn(api, 'patchRecord').mockRejectedValue(
      new RetainerApiError(412, 'precondition_failed', 'stale'),
    );
    const onDone = vi.fn();
    const { i18n } = renderEditor(onDone, contacts, {
      ...deal,
      relationReferences: undefined,
    } as PresentedRecord);
    await userEvent.click(await screen.findByRole('option', { name: 'Avi' }));
    screen.getByRole('combobox', { name: 'Contacts' }).focus();
    await userEvent.keyboard('{Control>}{Enter}{/Control}');
    expect(await screen.findByRole('button', { name: 'Retry with latest version' })).toBeTruthy();
    expect(selected('Avi')).toBe('true');
    act(() => i18n.activate('he'));
    expect(screen.getByRole('button', { name: 'ניסיון נוסף עם הגרסה העדכנית' })).toBeTruthy();
    expect(
      screen.getByText(
        'הרשומה השתנתה. הטיוטה נשמרה למטה. יש להשוות אותה לערך הנוכחי לפני ניסיון נוסף.',
      ),
    ).toBeTruthy();
    expect(selected('Avi')).toBe('true');
    expect(onDone).not.toHaveBeenCalled();
  });

  it('treats the same members in another order as no change', () => {
    expect(sameValue(contacts, [D, B], [B, D])).toBe(true);
    expect(sameValue(contacts, [B], [B, D])).toBe(false);
    expect(sameValue(contacts, [], [])).toBe(true);
    // Other fields compare as they are.
    expect(sameValue(stage, null, null)).toBe(true);
    expect(sameValue(stage, 'new', 'ready')).toBe(false);
  });

  it('finds the polymorphic relations that may point at an object', () => {
    const customer: FieldView = {
      ...contacts,
      name: 'customer',
      settings: { targetObjects: ['company', 'person'], relationCardinality: 'many_to_one' },
    };
    const deals = {
      nameSingular: 'deal',
      fields: [contacts, customer, { ...customer, name: 'hidden', isFilterable: false }],
    } as unknown as ObjectView;
    expect(
      polymorphicLinksTo([deals], 'person').map((l) => [l.object.nameSingular, l.field.name]),
    ).toEqual([['deal', 'customer']]);
    expect(polymorphicLinksTo([deals], 'deal')).toEqual([]);
    expect(pointsAt(customer, A)).toEqual({ eq: A });
  });

  it('finds records pointing here with eq on one record and containsAny on a set', () => {
    expect(pointsAt(contacts, A)).toEqual({ containsAny: [A] });
    expect(pointsAt({ ...contacts, settings: { relationCardinality: 'many_to_one' } }, A)).toEqual({
      eq: A,
    });
    expect(
      pointsAt(
        { ...contacts, settings: { relationCardinality: 'many_to_many', isInverse: true } },
        A,
      ),
    ).toEqual({ containsAny: [A] });
  });
});

describe('RecordView events tab', () => {
  const company = {
    nameSingular: 'company',
    labelSingular: 'Company',
    labelPlural: 'Companies',
    class: 'entity',
    fields: [],
  } as unknown as ObjectView;
  const person = {
    nameSingular: 'person',
    labelSingular: 'Person',
    labelPlural: 'People',
    class: 'entity',
    fields: [
      {
        ...stage,
        type: 'relation',
        name: 'company',
        label: 'Employer',
        settings: { targetObject: 'company', rollUpEvents: true },
      },
    ],
  } as unknown as ObjectView;
  const conversation = {
    nameSingular: 'conversation',
    labelSingular: 'Conversation',
    labelPlural: 'Conversations',
    class: 'event',
    fields: [],
  } as unknown as ObjectView;
  const acme = {
    id: 'c1',
    object: 'company',
    label: 'Acme',
    updatedAt: '2026-11-03T12:00:00.000Z',
    fields: {},
  } as unknown as PresentedRecord;

  it('names participants and rollup sources from the page’s references, one request in all', async () => {
    const events = vi.spyOn(api, 'recordActivity').mockResolvedValue({
      items: [
        {
          id: 'e1',
          kind: 'event',
          at: '2026-10-20T10:00:00.000Z',
          object: 'conversation',
          event: {
            occurredAt: '2026-10-20T10:00:00.000Z',
            channel: 'email',
            externalId: null,
            title: 'Renewal call',
            summary: null,
            participants: {
              matched: [
                { id: 'l1', handle: 'dana@acme.test', role: null, recordId: 'p1' },
                { id: 'l2', handle: 'gone@acme.test', role: null, recordId: 'p9' },
              ],
              unmatched: [],
            },
            about: [],
          },
          via: { kind: 'rollup', field: 'company', record: 'p1' },
        },
      ],
      nextCursor: null,
      references: { p1: { id: 'p1', object: 'person', label: 'Dana Levi' } },
    } as never);
    const record = vi.spyOn(api, 'record');
    render(
      <QueryClientProvider client={new QueryClient()}>
        <WorkspaceContext.Provider
          value={{
            session: {
              workspace: { id: 'w1' },
              actor: { type: 'agent', id: 'a1' },
              scopes: ['read'],
            } as unknown as Session,
            schema: { objects: [company, person, conversation] } as unknown as SchemaDescription,
          }}
        >
          <RecordView record={acme} requestedId="c1" nav={{ tab: 'events', set: vi.fn() }} />
        </WorkspaceContext.Provider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText('Renewal call')).toBeTruthy();
    expect(screen.getByText(`Rolled up via ${isolatedName('Employer')} of`)).toBeTruthy();
    // The rollup source and the participant: both named from the map.
    expect(screen.getAllByRole('link', { name: 'Dana Levi' })).toHaveLength(2);
    // A participant the map leaves out is unavailable, not fetched.
    expect(screen.getByText('Unavailable record')).toBeTruthy();
    expect(events).toHaveBeenCalledOnce();
    expect(record).not.toHaveBeenCalled();
  });
});

it('toggles a text field between literal and rendered Markdown without writing', async () => {
  const field = {
    ...stage,
    type: 'text',
    name: 'notes',
    label: 'Notes',
    settings: {},
  } as FieldView;
  const shown = { ...record, fields: { notes: '**שלום**' } };
  const workspace = {
    session: { workspace: { id: 'w1' }, actor: {} },
    schema: { objects: [] },
  } as unknown as { session: Session; schema: SchemaDescription };
  const patch = vi.spyOn(api, 'patchRecord');
  render(
    <WorkspaceContext.Provider value={workspace}>
      <FieldProperty record={shown} field={field} editable={false} onHistory={() => {}} />
    </WorkspaceContext.Provider>,
  );
  expect(screen.getByText('**שלום**')).toBeTruthy();
  await userEvent.click(
    screen.getByRole('button', { name: `Render Markdown for ${isolatedName('Notes')}` }),
  );
  expect(screen.getByText('שלום').tagName).toBe('STRONG');
  await userEvent.click(
    screen.getByRole('button', { name: `Show plain text for ${isolatedName('Notes')}` }),
  );
  expect(screen.getByText('**שלום**')).toBeTruthy();
  expect(patch).not.toHaveBeenCalled();
});

it('renders a Markdown text field by default and never embeds remote images from its value', async () => {
  const field = {
    ...stage,
    type: 'text',
    name: 'notes',
    label: 'Notes',
    settings: { format: 'markdown' },
  } as FieldView;
  const notes = '**Decision**\n\n![Attachment](https://example.test/attachment.png)';
  const workspace = {
    session: { workspace: { id: 'w1' }, actor: {} },
    schema: { objects: [] },
  } as unknown as { session: Session; schema: SchemaDescription };
  render(
    <WorkspaceContext.Provider value={workspace}>
      <FieldProperty
        record={{ ...record, fields: { notes } }}
        field={field}
        editable={false}
        onHistory={() => {}}
      />
    </WorkspaceContext.Provider>,
  );
  expect(screen.getByText('Decision').tagName).toBe('STRONG');
  expect(screen.getByText('Attachment')).toBeTruthy();
  expect(screen.queryByRole('img', { name: 'Attachment' })).toBeNull();
  await userEvent.click(
    screen.getByRole('button', { name: `Show plain text for ${isolatedName('Notes')}` }),
  );
  expect(screen.getByText(/\*\*Decision\*\*/)).toBeTruthy();
});

it('keeps empty values visible and sets direction per Markdown block', async () => {
  const field = {
    ...stage,
    type: 'text',
    name: 'notes',
    label: 'Notes',
    settings: {},
  } as FieldView;
  const workspace = {
    session: { workspace: { id: 'w1' }, actor: {} },
    schema: { objects: [] },
  } as unknown as { session: Session; schema: SchemaDescription };
  const show = (notes: string) => (
    <WorkspaceContext.Provider value={workspace}>
      <FieldProperty
        record={{ ...record, fields: { notes } }}
        field={field}
        editable={false}
        onHistory={() => {}}
      />
    </WorkspaceContext.Provider>
  );
  const { rerender } = render(
    show('# English\n\n## שלום\n\n| First | שני |\n| --- | --- |\n| one | שתיים |'),
  );
  await userEvent.click(
    screen.getByRole('button', { name: `Render Markdown for ${isolatedName('Notes')}` }),
  );
  expect(screen.getByText('שלום').closest('[dir]')?.getAttribute('dir')).toBe('rtl');
  expect(screen.getByText('שתיים').closest('[dir]')?.getAttribute('dir')).toBe('rtl');
  rerender(show(''));
  expect(screen.getByText('—')).toBeTruthy();
});

describe('record summary', () => {
  const object = {
    class: 'entity',
    labelField: 'title',
    summaryFields: ['stage', 'contact', 'total'],
    fields: [
      stage,
      { ...stage, name: 'contact', type: 'relation' },
      { ...stage, name: 'total', type: 'money' },
    ],
  } as ObjectView;
  it('reads option labels, resolved relations and zero amounts in the configured order', () => {
    const items = recordSummary(
      {
        ...record,
        fields: { stage: 'ready', contact: 'p', total: { currency: 'USD', amountMicros: 0 } },
        relationReferences: { p: { id: 'p', object: 'patient', label: 'מעיין' } },
      },
      object,
    );
    expect(items.map((i) => i.value)).toEqual(['Ready', 'מעיין', expect.stringContaining('0')]);
  });
  it('omits empty, stale and unresolved fields and never displays raw relation IDs', () => {
    expect(
      recordSummary({ ...record, fields: { stage: null, contact: 'id', total: null } }, object),
    ).toEqual([]);
    expect(recordSummary(record, { ...object, summaryFields: ['removed'] })).toEqual([]);
    expect(recordSummary(record)).toEqual([]);
  });
});

it('translates exact field controls in place while keeping the mixed field label and Markdown state', async () => {
  const name = 'הערה Notes';
  const field = { ...stage, type: 'text', name: 'notes', label: name, settings: {} } as FieldView;
  const shown = { ...record, fields: { notes: '**דנה Levi**' } };
  const workspace = {
    session: { workspace: { id: 'w1' }, actor: {} },
    schema: { objects: [] },
  } as unknown as { session: Session; schema: SchemaDescription };
  const { i18n } = render(
    <WorkspaceContext.Provider value={workspace}>
      <FieldProperty record={shown} field={field} editable={false} onHistory={() => {}} />
    </WorkspaceContext.Provider>,
  );
  await userEvent.click(
    screen.getByRole('button', { name: `Render Markdown for ${isolatedName(name)}` }),
  );
  const toggle = screen.getByRole('button', { name: `Show plain text for ${isolatedName(name)}` });
  act(() => i18n.activate('he'));
  expect(screen.getByRole('button', { name: `הצגת טקסט רגיל עבור ${isolatedName(name)}` })).toBe(
    toggle,
  );
  expect(screen.getByText('דנה Levi').tagName).toBe('STRONG');
  expect(screen.getByText(name)).toBeTruthy();
});
