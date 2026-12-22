import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { renderLocalized } from '../../test-render.js';
import { AssignedToYou } from './assigned-to-you.js';

vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<object>()),
  Link: ({ children }: { children: ReactNode }) => <a href="/x">{children}</a>,
}));
afterEach(() => vi.restoreAllMocks());

const show = (type: string, isFilterable: boolean) => {
  const assigned = vi
    .spyOn(api, 'assigned')
    .mockResolvedValue({ items: [], truncated: false } as never);
  const fields = [{ name: 'owner', label: 'Owner', type, isFilterable, settings: {} }];
  const task = { nameSingular: 'task', labelPlural: 'Tasks', class: 'entity', fields };
  const session = { workspace: { id: 'w' }, actor: { type: 'user', id: 'me' } };
  renderLocalized(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceContext value={{ session, schema: { objects: [task] } } as never}>
        <AssignedToYou />
      </WorkspaceContext>
    </QueryClientProvider>,
  );
  return assigned;
};

it('links to everything assigned to the reader', async () => {
  show('member', true);
  await screen.findByText(/Nothing new was assigned/);
  expect(screen.getByRole('link').textContent).toContain('Tasks');
});

it('shows news from a field that cannot be filtered, with no list to open', async () => {
  show('member', false);
  await screen.findByText(/Nothing new was assigned/);
  expect(screen.queryByRole('link')).toBeNull();
});

it('stays out of a workspace with no member field', () => {
  expect(show('text', true)).not.toHaveBeenCalled();
  expect(screen.queryByRole('heading')).toBeNull();
});
