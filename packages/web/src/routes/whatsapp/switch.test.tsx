import type { SchemaDescription, Session } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { renderLocalized as render } from '../../test-render.js';
import { WhatsAppPageSwitch } from './switch.js';

const numbers = [{ number: '+12025550123', connected: true }];
const state = (on: boolean, connected = true) =>
  ({ on, numbers: connected ? numbers : [] }) as Awaited<ReturnType<typeof api.whatsAppPage>>;

function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WorkspaceContext.Provider
        value={{
          session: {
            actor: { type: 'user', id: 'dana', name: 'Dana' },
            scopes: ['admin'],
            workspace: { id: 'workspace', name: 'Clinic' },
          } as unknown as Session,
          schema: { objects: [] } as unknown as SchemaDescription,
        }}
      >
        <WhatsAppPageSwitch />
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
  return client;
}
const keys = [
  ['workspace', 'whatsapp', 'chats', {}],
  ['workspace', 'whatsapp', 'chat', 'one'],
];
const kept = (client: QueryClient) => keys.filter((key) => client.getQueryData(key)).length;

afterEach(() => vi.restoreAllMocks());

it('forgets the chats already read when an Admin turns the page off', async () => {
  vi.spyOn(api, 'whatsAppPage').mockResolvedValue(state(true));
  const set = vi.spyOn(api, 'setWhatsAppPage').mockResolvedValue(state(false));
  const client = show();
  for (const key of keys) client.setQueryData(key, { pages: [], pageParams: [] });
  const control = await screen.findByRole('switch', { name: 'WhatsApp page' });
  expect(kept(client)).toBe(2);
  fireEvent.click(control);
  await waitFor(() => expect(kept(client)).toBe(0));
  expect(set).toHaveBeenCalledWith(false);
});

it('forgets them too when a read says someone else turned it off', async () => {
  vi.spyOn(api, 'whatsAppPage').mockResolvedValue(state(false));
  const client = show();
  for (const key of keys) client.setQueryData(key, { pages: [], pageParams: [] });
  await waitFor(() => expect(kept(client)).toBe(0));
});

it('stays while the page is on without a number, so it can be turned off', async () => {
  vi.spyOn(api, 'whatsAppPage').mockResolvedValue(state(true, false));
  show();
  expect(await screen.findByRole('switch', { name: 'WhatsApp page' })).toBeTruthy();
});

it('says when the change failed', async () => {
  vi.spyOn(api, 'whatsAppPage').mockResolvedValue(state(false));
  vi.spyOn(api, 'setWhatsAppPage').mockRejectedValue(new Error('no'));
  show();
  fireEvent.click(await screen.findByRole('switch', { name: 'WhatsApp page' }));
  expect(await screen.findByText('Couldn’t change the WhatsApp page. Try again.')).toBeTruthy();
});
