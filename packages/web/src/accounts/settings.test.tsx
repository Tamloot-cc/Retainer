import type { AgentCapabilities, WorkspaceRole } from '@retainer/shared';
import { WORKSPACE_BINDING_REQUIREMENTS } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { account } from '../api/account.js';
import { type AgentWhatsAppStatus, api, WorkspaceContext } from '../api/client.js';
import { UiLanguageContext } from '../locales/context.js';
import { router } from '../routes/extensions/test-router.js';
import { renderLocalized as render } from '../test-render.js';
import { AccountContext, type AccountState } from './context.js';
import { SettingsPage } from './settings.js';
import { useSettingsWrite } from './settings-errors.js';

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
  trusted: false,
} satisfies AgentWhatsAppStatus;

function openSettings(
  role: WorkspaceRole,
  tab: string,
  whatsapp: AgentWhatsAppStatus,
  numbers: AgentCapabilities['numbers'] = [],
) {
  router.search = { tab };
  const user = { id: 'dana', name: 'Dana', email: 'dana@example.test', uiLanguage: null };
  const state: AccountState = {
    account: { user, organizations: [], invitations: [], providers: [] },
    workspace: { id: 'w1', slug: 'work', name: 'Work', role },
    organization: {
      id: 'org1',
      name: 'Example',
      ...(tab === 'organization' ? { role: 'owner' as const } : {}),
    },
  };
  vi.spyOn(api, 'agentWhatsApp').mockResolvedValue(whatsapp);
  vi.spyOn(api, 'agentCapabilities').mockResolvedValue({
    numbers,
    voices: [],
    recordTypes: [],
    extensionTools: [],
    templates: [],
    missing: [],
    types: '',
  });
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
  if (tab === 'organization')
    vi.spyOn(account, 'organization').mockResolvedValue({
      id: 'org1',
      name: 'Example',
      role: 'owner',
      members: [],
      invitations: [],
      workspaces: [0, 1, 2, 3].map((members) => ({
        id: `w${members}`,
        slug: `work${members}`,
        name: `Workspace ${members}`,
        members,
      })),
    });
  vi.spyOn(account, 'keys').mockResolvedValue({ keys: [] });
  vi.spyOn(account, 'workspaceConnections').mockResolvedValue({ connections: [] });
  return render(
    <UiLanguageContext.Provider value={{ locale: 'en', apply: () => {} }}>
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
                workspace: {
                  ...state.workspace,
                  initialized: true,
                  schemaVersion: 1,
                  templates: [],
                },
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
      </QueryClientProvider>
    </UiLanguageContext.Provider>,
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
      .getAllByRole('heading', {
        name: /^(Chat with the agent on WhatsApp|Phone numbers|API keys|Connected apps)$/,
      })
      .map((heading) => heading.textContent),
  ).toEqual(['Chat with the agent on WhatsApp', 'Phone numbers', 'API keys', 'Connected apps']);
});

it('opens WhatsApp for an editor following the old WhatsApp link', async () => {
  openSettings('editor', 'whatsapp', available);

  await screen.findByRole('button', { name: 'Connect WhatsApp' });
  expect(screen.getByRole('button', { name: 'Connections' }).getAttribute('aria-current')).toBe(
    'page',
  );
  expect(screen.queryByRole('heading', { name: 'API keys' })).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Connected apps' })).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Members using WhatsApp' })).toBeNull();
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

it('translates a mounted key dialog, keeps its draft, and blocks an uncertain creation', async () => {
  const create = vi
    .spyOn(account, 'createKey')
    .mockRejectedValue(new Error('private response detail'));
  const { i18n } = openSettings('admin', 'connections', available);
  const opener = await screen.findByRole('button', { name: 'Create key' });
  await userEvent.click(opener);
  const input = screen.getByRole('textbox', { name: 'Name' }) as HTMLInputElement;
  await userEvent.type(input, 'דנה Levi · Acme Q4');
  act(() => i18n.activate('he'));
  expect(screen.getByRole('textbox', { name: 'שם' })).toBe(input);
  expect(input.value).toBe('דנה Levi · Acme Q4');
  await userEvent.click(screen.getByRole('button', { name: 'קריאה בלבד' }));
  await userEvent.click(screen.getByRole('button', { name: 'יצירת מפתח' }));
  expect((await screen.findByRole('alert')).textContent).toContain('ייתכן שהמפתח נוצר');
  expect(screen.queryByText('private response detail')).toBeNull();
  expect(create).toHaveBeenCalledWith('w1', {
    name: 'דנה Levi · Acme Q4',
    access: 'read',
    worksForMe: false,
  });
  expect((screen.getByRole('button', { name: 'יצירת מפתח' }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  act(() => i18n.activate('en'));
  expect(screen.getByRole('alert').textContent).toContain('The key may have been created');
  expect(create).toHaveBeenCalledTimes(1);
});

function NavigationWrite({ submit }: { submit: () => Promise<unknown> }) {
  const write = useSettingsWrite('createWorkspace', true);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void write.run(submit);
      }}
    >
      <button type="submit" disabled={write.busy}>
        Submit
      </button>
    </form>
  );
}

it('keeps a successful navigation write locked while the current page is still mounted', async () => {
  const submit = vi.fn().mockResolvedValue(undefined);
  render(<NavigationWrite submit={submit} />);
  const button = screen.getByRole('button', { name: 'Submit' }) as HTMLButtonElement;
  await userEvent.click(button);
  expect(button.disabled).toBe(true);
  await userEvent.click(button);
  expect(submit).toHaveBeenCalledTimes(1);
});

it('renders organization workspace membership counts in both languages including the Hebrew dual', async () => {
  const { i18n } = openSettings('admin', 'organization', available);
  await screen.findByText('0 assigned members', { exact: true });
  for (const name of ['1 assigned member', '2 assigned members', '3 assigned members'])
    expect(screen.getByText(name, { exact: true })).toBeTruthy();
  act(() => i18n.activate('he'));
  for (const name of ['אין חברים משויכים', 'חבר אחד משויך', 'שני חברים משויכים', '3 חברים משויכים'])
    expect(screen.getByText(name, { exact: true })).toBeTruthy();
});

it('lists the workspace’s numbers with who answers each, for admins only', async () => {
  const numbers = [
    {
      id: 'n1',
      number: '+12025550100',
      whatsapp: true,
      answeredBy: { agentId: 'desk', name: 'Front desk' },
    },
    { id: 'n2', number: '+12025550101', whatsapp: false, answeredBy: null },
  ];
  const { unmount } = openSettings('admin', 'connections', available);
  await screen.findByText('No phone numbers yet', { exact: false });
  unmount();
  openSettings('admin', 'connections', available, numbers);
  const answered = (await screen.findByText('+12025550100')).closest('tr');
  const free = screen.getByText('+12025550101').closest('tr');
  if (!answered || !free) throw new Error('Missing number rows');
  within(answered).getByText('WhatsApp');
  within(answered).getByRole('link', { name: 'Front desk' });
  within(free).getByText('Not answered');
  expect(within(free).queryByText('WhatsApp')).toBeNull();
});

it('does not read the numbers for an editor', async () => {
  openSettings('editor', 'connections', available);
  await screen.findByRole('button', { name: 'Connect WhatsApp' });
  expect(screen.queryByRole('heading', { name: 'Phone numbers' })).toBeNull();
  expect(api.agentCapabilities).not.toHaveBeenCalled();
});
