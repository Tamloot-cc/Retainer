import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { type Account, account as api, type CliBrowserApproval } from '../api/account.js';
import { renderLocalized as render } from '../test-render.js';
import { CliApprovalPage } from './cli-approval.js';

const account: Account = {
  user: { id: 'user', name: 'Dana', email: 'dana@example.test', uiLanguage: null },
  organizations: [],
  invitations: [],
  providers: ['google'],
};
function mount(status: CliBrowserApproval['status']) {
  vi.spyOn(api, 'cliApproval').mockResolvedValue({
    id: 'request',
    loginId: 'login',
    kind: 'elevation',
    mode: 'unattended',
    status,
    expiresAt: '2026-12-12T10:00:00Z',
    connectedAt: '2026-12-11T10:00:00Z',
    resultId: null,
    targetName: 'Sales',
    machineName: 'Laptop',
    passkey: null,
    action: { operation: 'elevate', arguments: { minutes: 30, reason: 'Review duplicates' } },
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CliApprovalPage id="request" account={account} />
    </QueryClientProvider>,
  );
}
afterEach(() => {
  vi.restoreAllMocks();
});
it('shows the risk and allows denial without a passkey', async () => {
  const decide = vi.spyOn(api, 'decideCliApproval').mockResolvedValue({ status: 'denied' });
  mount('pending');
  expect(await screen.findByText('Review duplicates')).toBeTruthy();
  expect(screen.getByText('30 minutes')).toBeTruthy();
  expect(screen.getByText(/deleting the workspace/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Allow' }).hasAttribute('disabled')).toBe(true);
  await userEvent.click(screen.getByRole('button', { name: 'Deny' }));
  expect(decide).toHaveBeenCalledWith('request', false, undefined);
  expect(await screen.findByText('Denied. Return to the terminal.')).toBeTruthy();
  expect(screen.queryByText(/End access in/)).toBeNull();
});
it('keeps expired links readable without offering actions', async () => {
  mount('expired');
  expect(await screen.findByText('This request is expired.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Deny' })).toBeNull();
  expect(screen.queryByText(/Act without asking/)).toBeNull();
});
