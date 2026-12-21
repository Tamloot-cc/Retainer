import type { AutomationStatus, SchemaDescription, Session } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { renderLocalized as render } from '../../test-render.js';
import { AutomationChangeCard } from './change.js';

const session = { workspace: { id: 'workspace' }, scopes: ['read', 'write', 'admin'] } as Session;
const impact = {
  state: 'archived',
  live: 0,
  scheduled: 0,
  held: 0,
  admitted: 0,
  lateCalls: 0,
  unread: false,
  lines: 0,
  channels: [],
  keepsAnswering: false,
  liveChoice: false,
  heldChoice: false,
  finishResumesLive: false,
  blockers: [],
};
const rules = ['0 9 * * 1', '0 9 * * 2'].map((cron, index) => ({
  id: `rule-${index + 1}`,
  mode: 'start' as const,
  source: { kind: 'schedule' as const, cron },
  keyMode: 'occurrence' as const,
}));

function show(offered: typeof rules) {
  const setup = { requestId: 'request', revision: 'revision', title: 'Reminders' };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceContext.Provider
        value={{ session, schema: { objects: [] } as unknown as SchemaDescription }}
      >
        <AutomationChangeCard
          setup={setup as AutomationStatus}
          review={{
            action: 'restore_archive',
            component: { kind: 'plan' },
            role: 'admin',
            digest: 'digest',
            state: 'pending',
            impact: { ...impact, rules: offered },
          }}
        />
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.spyOn(api, 'jobCapabilities').mockRejectedValue(new Error('unused'));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('asks which start rules to turn on when a restore cannot tell, and sends the choice', async () => {
  const decide = vi.spyOn(api, 'decideAutomationChange').mockRejectedValue(new Error('stop here'));
  show(rules);
  expect(screen.getByText(/We don’t know which rules were on/)).toBeTruthy();
  const [first, second] = screen.getAllByRole('checkbox');
  expect([first, second].map((box) => (box as HTMLInputElement).checked)).toEqual([false, false]);
  await userEvent.click(second as HTMLElement);
  await userEvent.click(screen.getByRole('button', { name: 'Restore' }));
  await waitFor(() =>
    expect(decide).toHaveBeenCalledWith(
      'request',
      expect.objectContaining({ decision: 'approve', impact: 'digest', rules: ['rule-2'] }),
    ),
  );
});

it('says so when none of the earlier rules can be turned back on', async () => {
  const decide = vi.spyOn(api, 'decideAutomationChange').mockRejectedValue(new Error('stop here'));
  show([]);
  expect(screen.getByText(/earlier rules can’t be turned back on/)).toBeTruthy();
  await userEvent.click(screen.getByRole('button', { name: 'Restore' }));
  await waitFor(() =>
    expect(decide).toHaveBeenCalledWith('request', expect.objectContaining({ rules: [] })),
  );
});
