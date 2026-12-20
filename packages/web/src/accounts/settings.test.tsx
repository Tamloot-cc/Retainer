import type { WorkspaceRole } from '@retainer/shared';
import { WORKSPACE_BINDING_REQUIREMENTS } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { account } from '../api/account.js';
import { type AgentWhatsAppStatus, api, WorkspaceContext } from '../api/client.js';
import { router } from '../routes/extensions/test-router.js';
import { renderLocalized as render } from '../test-render.js';
import { AccountContext, type AccountState } from './context.js';
import { SettingsPage } from './settings.js';

vi.mock('@tanstack/react-router', async (original) =>
  (await import('../routes/extensions/test-router.js')).mockRouter(original),
);
afterEach(() => {
  vi.restoreAllMocks();
  router.reset();
});

const available = {
  available: true,
  connected: false,
  connectedElsewhere: false,
  masked: null,
  blocked: false,
  replaced: false,
  chatUrl: null,
} satisfies AgentWhatsAppStatus;

function openSettings(role: WorkspaceRole, tab: string, whatsapp: AgentWhatsAppStatus) {
  router.search = { tab };
  const user = { id: 'dana', name: 'Dana', email: 'dana@example.test', uiLanguage: null };
  const state: AccountState = {
    account: { user, organizations: [], invitations: [], providers: [] },
    workspace: { id: 'w1', slug: 'work', name: 'Work', role },
    organization: { id: 'org1', name: 'Example' },
  };
  vi.spyOn(api, 'agentWhatsApp').mockResolvedValue(whatsapp);
  vi.spyOn(api, 'agentWhatsAppMembers').mockResolvedValue({ links: [], blocked: [] });
  vi.spyOn(account, 'members').mockResolvedValue({
    role,
    members: [
      {
        userId: user.id,
        name: user.name,
        email: user.email,
        organizationRole: 'member',
        role,
        joinedAt: '2026-12-01T00:00:00Z',
      },
    ],
    candidates: [],
    invitations: [],
  });
  vi.spyOn(account, 'keys').mockResolvedValue({ keys: [] });
  vi.spyOn(account, 'workspaceConnections').mockResolvedValue({ connections: [] });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AccountContext.Provider value={state}>
        <WorkspaceContext.Provider
          value={{
            session: {
              workspace: state.workspace,
              actor: { type: 'user', id: user.id },
              scopes: ['read'],
              person: true,
            },
            schema: {
              workspace: { ...state.workspace, initialized: true, schemaVersion: 1, templates: [] },
              objects: [],
              valueFormats: {},
              workspaceBindings: { requirements: WORKSPACE_BINDING_REQUIREMENTS, current: null },
              builtIns: [],
            },
          }}
        >
          <SettingsPage />
        </WorkspaceContext.Provider>
      </AccountContext.Provider>
    </QueryClientProvider>,
  );
}

it('puts WhatsApp before credentials and apps for an admin following the old Agents link', async () => {
  openSettings('admin', 'agents', available);

  await screen.findByRole('button', { name: 'Connect WhatsApp' });
  expect(screen.getByRole('button', { name: 'Connections' }).getAttribute('aria-current')).toBe(
    'page',
  );
  expect(
    screen
      .getAllByRole('heading', { name: /^(Workspace agent on WhatsApp|API keys|Connected apps)$/ })
      .map((heading) => heading.textContent),
  ).toEqual(['Workspace agent on WhatsApp', 'API keys', 'Connected apps']);
});

it('opens WhatsApp for an editor following the old WhatsApp link', async () => {
  openSettings('editor', 'whatsapp', available);

  await screen.findByRole('button', { name: 'Connect WhatsApp' });
  expect(screen.getByRole('button', { name: 'Connections' }).getAttribute('aria-current')).toBe(
    'page',
  );
  expect(screen.queryByRole('heading', { name: 'API keys' })).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Connected apps' })).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Member connections' })).toBeNull();
  expect(account.keys).not.toHaveBeenCalled();
  expect(account.workspaceConnections).not.toHaveBeenCalled();
  expect(api.agentWhatsAppMembers).not.toHaveBeenCalled();
});

it('falls back to Workspace when an editor cannot use Connections', async () => {
  openSettings('editor', 'connections', { available: false });

  await screen.findByRole('row', { name: /Dana.*dana@example.test/ });
  expect(screen.getByRole('button', { name: 'Workspace' }).getAttribute('aria-current')).toBe(
    'page',
  );
  expect(screen.getByRole('heading', { name: 'Members' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Connections' })).toBeNull();
  expect(screen.queryByRole('textbox', { name: 'Workspace name' })).toBeNull();
});
