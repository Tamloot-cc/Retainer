import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type ReactNode, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { renderLocalized as render } from '../../test-render.js';
import { navigation } from '../extensions/connect-return.js';
import { WhatsAppSettings } from '../extensions/whatsapp-settings.js';
import { EventDetailsView } from './event-details.js';
import { WhatsAppReply } from './whatsapp-reply.js';

function mount(component: ReactNode) {
  const query = new QueryClient();
  render(
    <QueryClientProvider client={query}>
      <WorkspaceContext.Provider
        value={{
          session: {
            actor: { type: 'user', id: 'member' },
            scopes: ['admin'],
            person: true,
            workspace: { id: 'workspace', name: 'Workspace', slug: 'workspace' },
          },
          schema: { objects: [] } as never,
        }}
      >
        {component}
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
  return userEvent.setup();
}

function SwitchRecipients() {
  const [id, select] = useState('a');
  return (
    <>
      <button type="button" onClick={() => select('b')}>
        Open other recipient
      </button>
      <EventDetailsView
        id={id}
        event={{
          channel: 'whatsapp',
          occurredAt: '2026-10-20T10:00:00.000Z',
          externalId: null,
          title: 'Reply',
          summary: null,
          participants: { matched: [], unmatched: [] },
          about: [],
        }}
        editable={false}
      />
    </>
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('starts a new-messages-only signup without offering history import', async () => {
  vi.spyOn(api, 'whatsApp').mockResolvedValue({
    available: true,
    registrationId: null,
    bindingError: false,
    connection: null,
  });
  const setup = vi
    .spyOn(api, 'whatsAppSetup')
    .mockResolvedValue({ url: 'https://app.kapso.ai/setup' });
  const go = vi.spyOn(navigation, 'assign').mockImplementation(() => {});
  const user = mount(<WhatsAppSettings />);
  expect(await screen.findByText(/Earlier chat history isn't imported/)).toBeTruthy();
  expect(screen.getByText(/texts you send and receive/)).toBeTruthy();
  expect(screen.getByText(/Imported conversations stay after you disconnect/)).toBeTruthy();
  expect(screen.getByText(/Meta unlinks companion devices/)).toBeTruthy();
  expect(screen.queryByRole('radio')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Continue to WhatsApp' }));
  await waitFor(() => expect(setup).toHaveBeenCalledWith());
  expect(go).toHaveBeenCalledWith('https://app.kapso.ai/setup');
});

it('tells an admin that a connection which asked for history will not import it', async () => {
  vi.spyOn(api, 'whatsApp').mockResolvedValue({
    available: true,
    registrationId: null,
    bindingError: false,
    connection: {
      id: 'connection',
      state: 'setup',
      business: null,
      history: 'unavailable',
      replies: false,
      syncIssue: null,
    },
  });
  mount(<WhatsAppSettings />);
  expect(
    await screen.findByText("Earlier chat history won't be imported. Only new messages sync."),
  ).toBeTruthy();
});

it('keeps the draft and disables another send when the outcome is unknown', async () => {
  vi.spyOn(api, 'whatsAppReply').mockResolvedValue({
    business: '+14155550101',
    recipient: '+972501234567',
    consent: 'opted_in',
    open: true,
    reason: null,
    attempts: [],
  });
  const send = vi
    .spyOn(api, 'whatsAppSend')
    .mockResolvedValue({ id: 'attempt', state: 'unconfirmed' });
  const user = mount(<WhatsAppReply eventId="event" />);
  const draft = await screen.findByRole('textbox', { name: 'Reply' });
  await user.type(draft, 'See you tomorrow');
  const button = screen.getByRole('button', { name: 'Send' });
  const chord = { key: 'Enter', ctrlKey: true };
  fireEvent.keyDown(draft, { ...chord, isComposing: true });
  await user.keyboard('{Enter}');
  expect((draft as HTMLTextAreaElement).value).toBe('See you tomorrow\n');
  await user.click(screen.getByRole('button', { name: 'Record opt-in' }));
  const evidence = screen.getByRole('textbox', {
    name: 'How the customer communicated their decision',
  });
  fireEvent.keyDown(evidence, chord);
  expect(send).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent.change(draft, { target: { value: 'A'.repeat(4097) } });
  fireEvent.keyDown(draft, chord);
  expect(screen.getByText('Enter between 1 and 4,096 characters.')).toBeTruthy();
  expect(send).not.toHaveBeenCalled();
  fireEvent.change(draft, { target: { value: 'See you tomorrow' } });
  fireEvent.keyDown(draft, chord);
  fireEvent.keyDown(draft, { ...chord, repeat: true });
  await screen.findByText(/Send unconfirmed/);
  fireEvent.keyDown(draft, chord);
  expect((draft as HTMLTextAreaElement).value).toBe('See you tomorrow');
  expect((button as HTMLButtonElement).disabled).toBe(true);
  expect(
    screen.getByRole('link', { name: 'Continue in WhatsApp Business' }).getAttribute('href'),
  ).toBe('https://wa.me/972501234567');
  expect(send).toHaveBeenCalledTimes(1);
});

it('retries an interrupted browser request with its original reply and request ID', async () => {
  vi.spyOn(api, 'whatsAppReply').mockResolvedValue({
    business: '+14155550101',
    recipient: '+972501234567',
    consent: 'opted_in',
    open: true,
    reason: null,
    attempts: [],
  });
  const send = vi.spyOn(api, 'whatsAppSend').mockRejectedValueOnce(new TypeError('Disconnected'));
  const user = mount(<WhatsAppReply eventId="event" />);
  const draft = await screen.findByRole('textbox', { name: 'Reply' });
  await user.type(draft, 'See you tomorrow');
  await user.click(screen.getByRole('button', { name: /^Send$/ }));
  const retry = await screen.findByRole('button', { name: 'Retry the same reply' });
  const [original] = send.mock.calls;
  if (!original) throw new Error('Expected an original attempt');
  const [, text, requestId] = original;
  send.mockResolvedValueOnce({ id: requestId, state: 'accepted' });
  await user.clear(draft);
  await user.type(draft, 'A separate draft');
  await user.click(retry);
  await screen.findByText('Accepted');
  expect(text).toBe('See you tomorrow');
  expect(send.mock.calls).toEqual([original, original]);
  expect((draft as HTMLTextAreaElement).value).toBe('A separate draft');
});

it('reconciles a lost response whose original reply was already accepted', async () => {
  const data = {
    business: '+14155550101',
    recipient: '+972501234567',
    consent: 'opted_in' as const,
    open: true,
    reason: null,
    attempts: [],
  };
  const read = vi.spyOn(api, 'whatsAppReply').mockResolvedValue(data);
  const send = vi.spyOn(api, 'whatsAppSend').mockImplementationOnce(async (_, __, id) => {
    read.mockResolvedValue({ ...data, attempts: [{ id, state: 'accepted' }] });
    throw new TypeError('Disconnected after acceptance');
  });
  const user = mount(<WhatsAppReply eventId="event" />);
  const draft = (await screen.findByRole('textbox', { name: 'Reply' })) as HTMLTextAreaElement;
  await user.type(draft, 'See you tomorrow');
  await user.click(screen.getByRole('button', { name: /^Send$/ }));
  await screen.findByText('Accepted');
  await waitFor(() => expect(draft.value).toBe(''));
  expect(screen.queryByRole('button', { name: 'Retry the same reply' })).toBeNull();
  expect(send).toHaveBeenCalledTimes(1);
});

it.each([false, true])(
  'keeps recipient drafts separate when switching, send in flight: %s',
  async (inFlight) => {
    vi.spyOn(api, 'whatsAppReply').mockImplementation(async (eventId) => ({
      business: '+14155550100',
      recipient: eventId === 'a' ? '+14155550101' : '+14155550102',
      consent: 'opted_in',
      open: true,
      reason: null,
      attempts: [],
    }));
    const send = vi.spyOn(api, 'whatsAppSend').mockImplementation(() => new Promise(() => {}));
    const user = mount(<SwitchRecipients />);
    await user.type(
      await screen.findByRole('textbox', { name: 'Reply' }),
      'Only for the first person',
    );
    if (inFlight) await user.click(screen.getByRole('button', { name: /^Send$/ }));
    await user.click(screen.getByRole('button', { name: 'Open other recipient' }));
    await screen.findByText(/to \+14155550102/);
    const draft = (await screen.findByRole('textbox', { name: 'Reply' })) as HTMLTextAreaElement;
    expect(draft.value).toBe('');
    expect(send).toHaveBeenCalledTimes(inFlight ? 1 : 0);
    if (inFlight) expect(send.mock.calls[0]?.[0]).toBe('a');
  },
);

it('translates the server blocker in place using its stable reason code', async () => {
  const data = {
    business: '+15550101',
    recipient: '+15550102',
    consent: 'withdrawn' as const,
    open: true,
    reason: 'Current customer consent is required.',
    reasonCode: 'consent_required' as const,
    attempts: [],
  };
  vi.spyOn(api, 'whatsAppReply').mockResolvedValue(data);
  const { i18n } = render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceContext.Provider
        value={{
          session: {
            actor: { type: 'user', id: 'member' },
            scopes: ['admin'],
            person: true,
            workspace: { id: 'workspace', name: 'Workspace', slug: 'workspace' },
          },
          schema: { objects: [] } as never,
        }}
      >
        <WhatsAppReply eventId="event-1" />
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
  expect(await screen.findByText(data.reason)).toBeTruthy();
  const send = screen.getByRole('button', { name: /^Send$/ });
  expect(send).toHaveProperty('disabled', true);
  await act(async () => i18n.activate('he'));
  expect(screen.getByText('נדרשת הסכמה עדכנית של הלקוח.')).toBeTruthy();
  expect(screen.getByRole('button', { name: /^שליחה$/ })).toBe(send);
  expect(send).toHaveProperty('disabled', true);
});
