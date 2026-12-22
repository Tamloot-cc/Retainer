import { RetainerApiError } from '@retainer/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as accountModule from '../api/account.js';
import { type Account, account as api } from '../api/account.js';
import { UiLanguageContext } from '../locales/context.js';
import { renderLocalized as render } from '../test-render.js';
import { OAuthConsent } from './oauth.js';

const account: Account = {
  user: { id: 'admin', name: 'Dana', email: 'dana@example.test', uiLanguage: null },
  providers: ['google'],
  invitations: [],
  organizations: [
    {
      id: 'org',
      name: 'Organization',
      role: 'member',
      workspaces: [
        { id: 'workspace', name: 'Sales', slug: 'sales', role: 'admin' },
        { id: 'other', name: 'Read-only', slug: 'other', role: 'viewer' },
      ],
    },
  ],
};
function mount(resource = '/v1', as = account) {
  window.history.replaceState(
    {},
    '',
    `/app/oauth/consent?${new URLSearchParams({
      resource: `${window.location.origin}${resource}`,
      client_id: 'reviewed-client',
      scope: 'read write offline_access',
      redirect_uri: 'https://app.example/callback',
    })}`,
  );
  vi.spyOn(api, 'oauthClient').mockResolvedValue({
    clientId: 'reviewed-client',
    name: 'Workspace app',
    uri: 'https://app.example',
  });
  return render(
    <UiLanguageContext.Provider value={{ locale: 'en', apply: () => {} }}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <OAuthConsent account={as} />
      </QueryClientProvider>
    </UiLanguageContext.Provider>,
  );
}
afterEach(() => {
  vi.restoreAllMocks();
  window.history.replaceState({}, '', '/app/');
});
it('lets a connected app act for its person unless they turn it off', async () => {
  const approve = vi
    .spyOn(api, 'oauthConsent')
    .mockRejectedValue(new Error('Test stops before redirect'));
  mount('/mcp');
  await userEvent.click(await screen.findByRole('radio', { name: /Sales/ }));
  const choice = screen.getByRole('switch', { name: 'Can act for me' });
  expect((choice as HTMLInputElement).checked).toBe(true);
  await userEvent.click(choice);
  await userEvent.click(screen.getByRole('button', { name: 'Allow' }));
  expect(approve).toHaveBeenCalledWith(
    expect.objectContaining({ workspaceId: 'workspace', trust: false }),
  );
});

describe('reviewed workspace app consent', () => {
  it('shows only admin workspaces and the approved actor, then binds approval to the installation generation', async () => {
    const options = vi.spyOn(api, 'oauthInstallations').mockResolvedValue({
      installations: [
        {
          id: 'installation',
          name: 'Reviewed app',
          version: '1.0.0',
          generation: 3,
          actor: 'integration',
          scopes: ['read', 'write'],
        },
      ],
    });
    const approve = vi
      .spyOn(api, 'oauthConsent')
      .mockRejectedValue(new Error('Test stops before redirect'));
    mount();
    expect(
      await screen.findByText(/\u2068Reviewed app\u2069 will act as an integration/),
    ).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'Read-only' })).toBeNull();
    expect(screen.getByText(/continues if you leave/)).toBeTruthy();
    expect(screen.getByText(/cannot read your personal memory/)).toBeTruthy();
    expect(options).toHaveBeenCalledWith('reviewed-client', 'workspace');
    expect(approve).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Allow' }));
    expect(
      await screen.findByText(
        'Could not confirm the connection. Check the app credentials in Extensions before starting another connection.',
      ),
    ).toBeTruthy();
    expect(approve).toHaveBeenCalledWith(
      expect.objectContaining({
        accept: true,
        workspaceId: 'workspace',
        installationId: 'installation',
        expectedGeneration: 3,
      }),
    );
  });
  it('requires an existing approved installation and never silently widens its scopes', async () => {
    vi.spyOn(api, 'oauthInstallations').mockResolvedValue({
      installations: [
        {
          id: 'installation',
          name: 'Read-only app',
          version: '1.0.0',
          generation: 1,
          actor: 'agent',
          scopes: ['read'],
        },
      ],
    });
    mount();
    expect(await screen.findByText(/\u2068Read-only app\u2069 will act as an agent/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Allow' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
  it('keeps personal MCP consent on its existing workspace picker and person identity', async () => {
    const options = vi.spyOn(api, 'oauthInstallations');
    mount('/mcp');
    expect(await screen.findByText(/as \u2068Dana\u2069/)).toBeTruthy();
    expect(screen.getByRole('radio', { name: /Read-only/ })).toBeTruthy();
    expect(screen.getByText(/Its changes show as/)).toBeTruthy();
    expect(options).not.toHaveBeenCalled();
  });
});

describe('an address pinned to one workspace', () => {
  const sales = '11111111-1111-4111-8111-111111111111';
  const support = '22222222-2222-4222-8222-222222222222';
  const pinnedAccount: Account = {
    ...account,
    organizations: [
      {
        id: 'org',
        name: 'Organization',
        role: 'member',
        workspaces: [
          { id: sales, name: 'Sales', slug: 'sales', role: 'editor' },
          { id: support, name: 'Support', slug: 'support', role: 'viewer' },
        ],
      },
    ],
  };

  it('offers only the workspace the address names, and consents for it', async () => {
    const approve = vi
      .spyOn(api, 'oauthConsent')
      .mockRejectedValue(new Error('Test stops before redirect'));
    mount(`/mcp/w/${support}`, pinnedAccount);
    expect(await screen.findByText(/as \u2068Dana\u2069/)).toBeTruthy();
    expect(screen.queryByRole('radio', { name: /Sales/ })).toBeNull();
    expect(screen.getByText('Support')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Allow' }));
    expect(
      await screen.findByText(
        'Could not confirm the connection. Check Connected apps in Your account before starting another connection.',
      ),
    ).toBeTruthy();
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: support }));
  });

  it("says so when the person can't reach that workspace", async () => {
    mount('/mcp/w/33333333-3333-4333-8333-333333333333', pinnedAccount);
    expect(await screen.findByText(/address is for/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
  });
});

it('translates a mounted consent, preserves the requested workspace and opt-in, and blocks uncertain resubmission', async () => {
  const approve = vi
    .spyOn(api, 'oauthConsent')
    .mockRejectedValue(new Error('internal provider secret'));
  const { i18n } = mount('/mcp', account);
  const workspace = await screen.findByRole('radio', { name: 'Sales' });
  await userEvent.click(workspace);
  const consent = screen.getByRole('switch', { name: 'Can act for me' });
  await userEvent.click(consent);
  await act(async () => i18n.activate('he'));
  expect(screen.getByRole('radio', { name: 'Sales' })).toBe(workspace);
  expect(screen.getByRole('switch', { name: 'יכול לפעול בשמי' })).toBe(consent);
  expect((consent as HTMLInputElement).checked).toBe(false);
  await userEvent.click(screen.getByRole('button', { name: 'אישור' }));
  expect(approve).toHaveBeenCalledWith({
    oauthQuery: window.location.search.slice(1),
    accept: true,
    workspaceId: 'workspace',
    trust: false,
  });
  expect(
    await screen.findByText(
      'לא ניתן לוודא שהחיבור הושלם. יש לבדוק את האפליקציות המחוברות בחשבון שלך לפני יצירת חיבור נוסף.',
    ),
  ).toBeTruthy();
  expect(screen.queryByText('internal provider secret')).toBeNull();
  expect((screen.getByRole('button', { name: 'אישור' }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => i18n.activate('en'));
  expect(
    await screen.findByText(
      'Could not confirm the connection. Check Connected apps in Your account before starting another connection.',
    ),
  ).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Allow' }) as HTMLButtonElement).disabled).toBe(true);
  expect(approve).toHaveBeenCalledTimes(1);
});

it('allows retrying a failed sign-out on the CLI consent screen', async () => {
  const signOut = vi
    .spyOn(accountModule, 'signOutOfAccount')
    .mockRejectedValue(new Error('session was not ended'));
  const { i18n } = mount('/cli', account);
  await act(async () => i18n.activate('he'));
  await userEvent.click(await screen.findByRole('button', { name: 'התנתקות' }));
  expect(
    await screen.findByText(
      'לא ניתן לוודא שההתנתקות הצליחה. כדאי לבדוק אם החשבון עדיין מחובר לפני ניסיון נוסף.',
    ),
  ).toBeTruthy();
  expect((screen.getByRole('button', { name: 'אישור החיבור' }) as HTMLButtonElement).disabled).toBe(
    false,
  );
  expect((screen.getByRole('button', { name: 'דחייה' }) as HTMLButtonElement).disabled).toBe(false);
  await userEvent.click(screen.getByRole('button', { name: 'התנתקות' }));
  expect(signOut).toHaveBeenCalledTimes(2);
});

it('keeps an uncertain CLI consent locked even after a failed account switch', async () => {
  const approve = vi
    .spyOn(api, 'oauthConsent')
    .mockRejectedValue(new Error('lost consent response'));
  const signOut = vi
    .spyOn(accountModule, 'signOutOfAccount')
    .mockRejectedValue(new Error('session was not ended'));
  vi.spyOn(api, 'trustOptions').mockResolvedValue({ passkey: null });
  mount('/cli', account);
  await userEvent.click(await screen.findByRole('button', { name: 'Allow connection' }));
  const uncertain =
    'Could not confirm the connection. Check Connected apps in Your account and the terminal before starting another connection.';
  expect(await screen.findByText(uncertain)).toBeTruthy();
  expect(
    (screen.getByRole('button', { name: 'Allow connection' }) as HTMLButtonElement).disabled,
  ).toBe(true);
  await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  expect(signOut).toHaveBeenCalledTimes(1);
  expect(
    await screen.findByText(
      'Could not sign out. Check whether you are still signed in before trying again.',
    ),
  ).toBeTruthy();
  expect(screen.getByText(uncertain)).toBeTruthy();
  expect(
    (screen.getByRole('button', { name: 'Allow connection' }) as HTMLButtonElement).disabled,
  ).toBe(true);
  expect((screen.getByRole('button', { name: 'Deny' }) as HTMLButtonElement).disabled).toBe(true);
  await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  expect(signOut).toHaveBeenCalledTimes(2);
  expect(approve).toHaveBeenCalledTimes(1);
});

it('asks for a recent sign-in before a login may act for its person, and saves nothing without one', async () => {
  vi.spyOn(api, 'trustOptions').mockResolvedValue({ passkey: null });
  const approve = vi
    .spyOn(api, 'oauthConsent')
    .mockRejectedValue(new RetainerApiError(403, 'sign_in_required', 'Sign in again'));
  mount('/cli', account);
  expect(await screen.findByText(/in every workspace I can open/)).toBeTruthy();
  const allow = screen.getByRole('button', { name: 'Allow connection' }) as HTMLButtonElement;
  await userEvent.click(allow);
  expect(await screen.findByRole('button', { name: 'Sign in again' })).toBeTruthy();
  // Nothing was saved, so the person can turn it off and connect.
  expect(allow.disabled).toBe(false);
  await userEvent.click(screen.getByRole('switch', { name: 'Can act for me' }));
  await userEvent.click(allow);
  expect(approve).toHaveBeenLastCalledWith(expect.objectContaining({ trust: false }));
});

it('connects nothing when the passkey is not confirmed', async () => {
  vi.spyOn(api, 'trustOptions').mockResolvedValue({
    passkey: { id: 'proof', options: { challenge: 'AAAA' } },
  });
  const approve = vi.spyOn(api, 'oauthConsent');
  mount('/cli', account);
  const allow = (await screen.findByRole('button', {
    name: 'Allow connection',
  })) as HTMLButtonElement;
  await userEvent.click(allow);
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(approve).not.toHaveBeenCalled();
  expect(allow.disabled).toBe(false);
});
