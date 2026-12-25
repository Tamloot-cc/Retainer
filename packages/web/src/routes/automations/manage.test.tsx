import type { AutomationDetail } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { renderLocalized as render } from '../../test-render.js';
import { AutomationManagement } from './manage.js';

vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<object>()),
  useNavigate: () => vi.fn(),
}));
vi.mock('./setup.js', () => ({ AutomationSetup: () => null }));
afterEach(() => vi.restoreAllMocks());

const target = { kind: 'plan' as const, id: 'plan' };
const read = (action: 'pause' | 'resume', expectedRevision: string) =>
  ({
    controls: [{ action, component: { kind: 'plan' }, expectedRevision }],
  }) as unknown as AutomationDetail;

function show() {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <WorkspaceContext
        value={
          {
            accounts: true,
            session: { workspace: { id: 'w' }, scopes: ['read', 'write'], actor: { type: 'user' } },
          } as never
        }
      >
        <AutomationManagement target={target} />
      </WorkspaceContext>
    </QueryClientProvider>,
  );
}

it('takes no second change until the first one’s new revision is read', async () => {
  let answer!: (detail: AutomationDetail) => void;
  vi.spyOn(api, 'getAutomation')
    .mockResolvedValueOnce(read('pause', 'r1'))
    .mockReturnValueOnce(new Promise((done) => (answer = done)));
  const change = vi
    .spyOn(api, 'requestAutomationChange')
    .mockResolvedValue({ applied: true, requestId: 'request' } as never);
  show();
  await userEvent.click(await screen.findByRole('button', { name: 'Pause' }));
  await waitFor(() => expect(api.getAutomation).toHaveBeenCalledTimes(2));
  // The change is made, but what is on screen is from before it.
  await new Promise((done) => setTimeout(done, 20));
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Pause' }).disabled).toBe(true);
  answer(read('resume', 'r2'));
  const resume = await screen.findByRole<HTMLButtonElement>('button', { name: 'Resume' });
  expect(resume.disabled).toBe(false);
  await userEvent.click(resume);
  expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: 'r2' }));
});

it('reads the controls again when a change is refused, so trying again works', async () => {
  vi.spyOn(api, 'getAutomation')
    .mockResolvedValueOnce(read('pause', 'r1'))
    .mockResolvedValue(read('pause', 'r2'));
  const change = vi
    .spyOn(api, 'requestAutomationChange')
    .mockRejectedValueOnce(new Error('It changed'))
    .mockResolvedValue({ applied: true, requestId: 'request' } as never);
  show();
  await userEvent.click(await screen.findByRole('button', { name: 'Pause' }));
  await screen.findByRole('alert');
  const pause = screen.getByRole<HTMLButtonElement>('button', { name: 'Pause' });
  await waitFor(() => expect(pause.disabled).toBe(false));
  await userEvent.click(pause);
  expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: 'r2' }));
});
