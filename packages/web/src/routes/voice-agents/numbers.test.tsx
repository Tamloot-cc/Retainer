import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { renderLocalized as render } from '../../test-render.js';
import { VoiceNumbers } from './numbers.js';

afterEach(() => vi.restoreAllMocks());

const own = { id: 'n1', number: '+12025550100', answeredBy: { agentId: 'agent', name: 'Desk' } };
const taken = { id: 'n2', number: '+12025550101', answeredBy: { agentId: 'b', name: 'Night' } };

const show = (admin: boolean, numbers: string[] = []) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <WorkspaceContext value={{ session: { workspace: { id: 'w' } } } as never}>
        <VoiceNumbers
          id="agent"
          numbers={numbers}
          whatsapp={[]}
          admin={admin}
          onChange={() => undefined}
        />
      </WorkspaceContext>
    </QueryClientProvider>,
  );

it('lets an Admin take a number, naming who answers it now, and undo it', async () => {
  const user = userEvent.setup();
  vi.spyOn(api, 'voiceNumbers').mockResolvedValue({ numbers: [taken] } as never);
  const set = vi.spyOn(api, 'setVoiceLine').mockResolvedValue({
    kind: 'phone',
    undo: { kind: 'phone', numberId: 'n2', agentId: 'b' },
  } as never);
  show(true);
  await user.click(await screen.findByRole('button', { name: /Another phone number/ }));
  await user.click(await screen.findByRole('option', { name: /answered by .*Night/ }));
  await user.click(screen.getByRole('button', { name: 'Answer this number' }));
  await waitFor(() =>
    expect(set).toHaveBeenLastCalledWith({ kind: 'phone', numberId: 'n2', agentId: 'agent' }),
  );
  await user.click(await screen.findByRole('button', { name: 'Undo' }));
  await waitFor(() =>
    expect(set).toHaveBeenLastCalledWith({ kind: 'phone', numberId: 'n2', agentId: 'b' }),
  );
});

it('lets an Admin stop answering a number', async () => {
  const user = userEvent.setup();
  vi.spyOn(api, 'voiceNumbers').mockResolvedValue({ numbers: [own] } as never);
  const set = vi
    .spyOn(api, 'setVoiceLine')
    .mockResolvedValue({ kind: 'phone', undo: null } as never);
  show(true, [own.number]);
  await user.click(await screen.findByRole('button', { name: 'Stop answering' }));
  await waitFor(() =>
    expect(set).toHaveBeenCalledWith({ kind: 'phone', numberId: 'n1', agentId: null }),
  );
});

it('shows others who chooses the number, with nothing to press', () => {
  const read = vi.spyOn(api, 'voiceNumbers');
  show(false);
  screen.getByText('No number yet. An Admin chooses one.');
  expect(screen.queryByRole('button')).toBeNull();
  expect(read).not.toHaveBeenCalled();
});
