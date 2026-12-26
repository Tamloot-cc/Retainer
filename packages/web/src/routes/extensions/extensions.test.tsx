import { RetainerApiError } from '@retainer/sdk';
import { type SchemaDescription, type Session, WHATSAPP_REGISTRATION_ID } from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { NetworkError } from '../../api/read-errors.js';
import { renderLocalized as render } from '../../test-render.js';
import { ViewContext, type ViewLevel } from '../view.js';
import { exaRegistrationId } from './branding.js';
import { navigation } from './connect-return.js';
import { ExtensionPage, InstallationCredentials, SourceSyncStatus } from './detail.js';
import { ExtensionsPage } from './list.js';
import { queryKey } from './model.js';
import { ExtensionInstallPage, ExtensionSetup } from './setup.js';
import { router } from './test-router.js';

vi.mock('@tanstack/react-router', async (original) =>
  (await import('./test-router.js')).mockRouter(original),
);

type Release = Awaited<ReturnType<typeof api.extensionCatalog>>['releases'][number];
const release: Release = {
  digest: 'a'.repeat(64),
  actorCeiling: 'integration',
  manifest: {
    manifestVersion: 1,
    universalId: 'e0548bb1-47fd-4de8-8edc-759e26a61e36',
    name: 'Fixture',
    version: '1.0.0',
    description: 'Connect the fixture service.',
    packageDigest: 'b'.repeat(64),
    serverVersions: ['0.1.0'],
    runtimeVersion: 'node24',
    protocolVersion: 1,
    execution: 'hosted',
    requestedActor: 'integration',
    scopes: ['read', 'write'],
    connection: 'workspace',
    createPeople: 'never',
    onSourceDelete: 'keep',
    views: [],
    functions: [],
    settings: {
      enabled: {
        type: 'boolean',
        label: 'Enabled',
        required: true,
        secret: false,
        reconnect: false,
      },
      apiKey: { type: 'string', label: 'API key', secret: true, required: true, reconnect: true },
    },
  },
};
const preview: Awaited<ReturnType<typeof api.previewExtension>> = {
  planDigest: 'c'.repeat(64),
  schemaVersion: 1,
  generation: 0,
  releaseDigest: release.digest,
  operations: [],
  views: [],
  grants: { actor: 'integration', scopes: ['read', 'write'], uses: [] },
  notices: [],
  warnings: ['Runtime activation is unavailable.'],
};
const whatsAppRelease: Release = {
  ...release,
  manifest: {
    ...release.manifest,
    universalId: WHATSAPP_REGISTRATION_ID,
    name: 'WhatsApp',
    settings: {},
  },
};
function mount(
  element: React.ReactNode,
  admin = true,
  person = false,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  level: ViewLevel = 'off',
) {
  return render(
    <QueryClientProvider client={client}>
      <WorkspaceContext.Provider
        value={{
          session: {
            actor: { type: 'user', id: 'admin' },
            scopes: admin ? ['admin'] : ['read'],
            workspace: { id: 'workspace' },
            person,
          } as Session,
          schema: { objects: [] } as unknown as SchemaDescription,
        }}
      >
        <ViewContext.Provider value={{ level, set: vi.fn() }}>{element}</ViewContext.Provider>
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
}
afterEach(() => {
  vi.restoreAllMocks();
  router.reset();
  window.history.replaceState(null, '', '/');
});
describe('extension pages and human approval', () => {
  it('retains an already verified setup draft and blocks submission while verification fails', async () => {
    router.params = { registration: release.manifest.universalId };
    const catalog = vi.spyOn(api, 'extensionCatalog').mockResolvedValue({ releases: [release] });
    vi.spyOn(api, 'extensions').mockResolvedValue({ installations: [] });
    const install = vi.spyOn(api, 'installExtension');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mount(<ExtensionInstallPage />, true, true, client);
    const field = await screen.findByLabelText('API key (required)');
    await userEvent.type(field, 'local-fixture-value');
    catalog.mockRejectedValueOnce(new NetworkError(new TypeError('Failed to fetch')));
    await act(async () => {
      await client.invalidateQueries({ queryKey });
    });
    expect(await screen.findByText('Couldn’t verify extension availability')).toBeTruthy();
    expect((screen.getByLabelText('API key (required)') as HTMLInputElement).value).toBe(
      'local-fixture-value',
    );
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: /^Install$/ });
    expect(submit.disabled).toBe(true);
    expect(install).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(submit.disabled).toBe(false));
    expect((screen.getByLabelText('API key (required)') as HTMLInputElement).value).toBe(
      'local-fixture-value',
    );
    expect(install).not.toHaveBeenCalled();
  });

  it('clears a protected snapshot on access loss and keys retained content to the workspace and scopes', async () => {
    const catalog = vi.spyOn(api, 'extensionCatalog').mockResolvedValue({ releases: [release] });
    vi.spyOn(api, 'extensions').mockResolvedValue({ installations: [] });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const app = (id: string, scopes: Session['scopes']) => (
      <QueryClientProvider client={client}>
        <WorkspaceContext.Provider
          value={{
            session: {
              actor: { type: 'user', id: 'same-person' },
              workspace: { id, name: id, slug: id },
              person: true,
              scopes,
            },
            schema: { objects: [] } as unknown as SchemaDescription,
          }}
        >
          <ExtensionsPage />
        </WorkspaceContext.Provider>
      </QueryClientProvider>
    );
    const refresh = () =>
      act(async () => {
        await client.invalidateQueries({ queryKey });
      });
    const name = 'Fixture';
    const { rerender } = render(app('first', ['admin']));
    expect(await screen.findByText(name)).toBeTruthy();

    const offline = new NetworkError(new TypeError('Failed to fetch'));
    catalog.mockRejectedValue(offline);
    await refresh();
    expect(await screen.findByText('Couldn’t refresh extensions')).toBeTruthy();
    expect(screen.getByText(name)).toBeTruthy();
    rerender(app('second', ['admin']));
    expect(await screen.findByText('Couldn’t load extensions')).toBeTruthy();
    expect(screen.queryByText(name)).toBeNull();
    rerender(app('first', ['read']));
    await waitFor(() => expect(catalog).toHaveBeenCalledTimes(4));
    expect(screen.queryByText(name)).toBeNull();

    rerender(app('first', ['admin']));
    expect(await screen.findByText(name)).toBeTruthy();
    catalog.mockRejectedValue(new RetainerApiError(403, 'forbidden', 'Access revoked'));
    await refresh();
    expect(await screen.findByText('You don’t have access to this information.')).toBeTruthy();
    expect(screen.queryByText(name)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    catalog.mockRejectedValue(offline);
    await refresh();
    expect(await screen.findByText('Couldn’t reach Retainer. Check your connection.')).toBeTruthy();
    expect(screen.queryByText(name)).toBeNull();
  });

  it('shows WhatsApp alongside the available extension cards without the signup form', async () => {
    vi.spyOn(api, 'extensionCatalog').mockResolvedValue({ releases: [release, whatsAppRelease] });
    vi.spyOn(api, 'extensions').mockResolvedValue({ installations: [] });
    const settings = vi.spyOn(api, 'whatsApp');
    mount(<ExtensionsPage />, true, true);
    const link = await screen.findByRole('link', { name: 'Set up WhatsApp' });
    expect(link.getAttribute('href')).toBe(`/extensions/new/${WHATSAPP_REGISTRATION_ID}`);
    const card = link.closest('li') as HTMLElement;
    expect(within(card).getByText('Version 1.0.0')).toBeTruthy();
    expect(card.querySelector('img')?.getAttribute('src')).toContain('whatsapp.webp');
    expect(card.querySelector('img')?.getAttribute('alt')).toBe('');
    expect(screen.queryByRole('form', { name: 'WhatsApp setup' })).toBeNull();
    expect(settings).not.toHaveBeenCalled();
  });

  it('runs WhatsApp signup on the setup page before exposing installation review', async () => {
    router.params = { registration: WHATSAPP_REGISTRATION_ID };
    vi.spyOn(api, 'extensionCatalog').mockResolvedValue({ releases: [whatsAppRelease] });
    vi.spyOn(api, 'extensions').mockResolvedValue({ installations: [] });
    const settings = {
      available: true,
      bindingError: false,
      registrationId: WHATSAPP_REGISTRATION_ID,
    };
    const query = vi.spyOn(api, 'whatsApp').mockResolvedValue({ ...settings, connection: null });
    const signup = vi
      .spyOn(api, 'whatsAppSetup')
      .mockResolvedValue({ url: 'https://kapso.example' });
    const assign = vi.spyOn(navigation, 'assign').mockImplementation(() => {});
    const connection = {
      id: 'connection',
      state: 'verified',
      business: null,
      history: 'new_only',
      replies: false,
      syncIssue: null,
    } as const;
    const verify = vi.spyOn(api, 'whatsAppVerify').mockImplementation(async () => {
      query.mockResolvedValue({ ...settings, connection });
      return connection;
    });
    const plan = vi.spyOn(api, 'previewExtension').mockResolvedValue(preview);
    mount(<ExtensionInstallPage />, true, true);
    expect(await screen.findByText(/Earlier chat history isn't imported/)).toBeTruthy();
    expect(plan).not.toHaveBeenCalled();
    query.mockResolvedValue({ ...settings, connection: { ...connection, state: 'setup' } });
    await userEvent.click(screen.getByRole('button', { name: 'Continue to WhatsApp' }));
    expect(signup).toHaveBeenCalledWith();
    expect(assign).toHaveBeenCalledWith('https://kapso.example');
    await userEvent.click(await screen.findByRole('button', { name: 'Check signup' }));
    expect(verify).toHaveBeenCalledOnce();
    await userEvent.click(await screen.findByRole('button', { name: 'Install' }));
    await vi.waitFor(() => expect(plan).toHaveBeenCalledOnce());
  });
  it('offers the newest numeric version once while retaining older installed release metadata', async () => {
    vi.spyOn(api, 'extensionCatalog').mockResolvedValue({
      releases: ['1.0.1', '1.0.10', '1.0.2'].map((version) => ({
        ...release,
        manifest: { ...release.manifest, version },
      })),
    });
    vi.spyOn(api, 'extensions').mockResolvedValue({ installations: [] });
    mount(<ExtensionsPage />);
    expect(await screen.findByText('Version 1.0.10')).toBeTruthy();
    expect(screen.queryByText('Version 1.0.1')).toBeNull();
    expect(screen.queryByText('1.0.2')).toBeNull();
    const setup = screen.getAllByRole('link', { name: 'Set up Fixture' });
    expect(setup).toHaveLength(1);
    expect(setup[0]?.getAttribute('href')).toBe(`/extensions/new/${release.manifest.universalId}`);
  });
  it('shows successful enumeration separately from pending and failed note imports', async () => {
    vi.spyOn(api, 'sourceSyncStatus').mockResolvedValue({
      lastSuccessfulScanAt: '2026-11-11T08:00:00Z',
      activeScan: null,
      pendingItems: 4,
      failedItems: 2,
    });
    mount(<SourceSyncStatus installationId="installation" />);
    expect(await screen.findByText(/Last successful scan:/)).toBeTruthy();
    expect(screen.getByText('4 pending imports · 2 failed imports')).toBeTruthy();
    expect(
      screen.getByText(/A completed scan can still have pending or failed imports/),
    ).toBeTruthy();
  });
  it('defaults contact creation safely and makes sharing consent explicit before review', async () => {
    const choices = {
      ...release,
      manifest: {
        ...release.manifest,
        settings: {
          share: {
            type: 'boolean' as const,
            label: 'Share accessible notes',
            description: 'Everyone in this Retainer workspace can read imported notes.',
            secret: false,
            reconnect: true,
            required: true,
            default: false,
            consent: true,
          },
          createPeople: {
            type: 'string' as const,
            label: 'Create people',
            secret: false,
            reconnect: false,
            required: true,
            default: 'never',
            options: ['never', 'contacted_first', 'everyone'],
          },
        },
      },
    };
    const plan = vi.spyOn(api, 'previewExtension').mockResolvedValue(preview);
    mount(
      <ExtensionSetup release={choices} mode="install" onCancel={() => {}} onDone={() => {}} />,
    );
    expect(
      screen.getByText('Everyone in this Retainer workspace can read imported notes.'),
    ).toBeTruthy();
    expect(
      (screen.getByRole('checkbox', { name: /^Share accessible notes/ }) as HTMLInputElement)
        .checked,
    ).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));
    expect(plan).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('checkbox', { name: /^Share accessible notes/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));
    await vi.waitFor(() => expect(plan).toHaveBeenCalledTimes(1));
    expect(plan.mock.calls[0]?.[0].settings).toEqual({ share: true, createPeople: 'never' });
  });

  const installation: NonNullable<React.ComponentProps<typeof ExtensionSetup>['installation']> = {
    id: 'installation',
    registrationId: release.manifest.universalId,
    version: '1.0.0',
    releaseDigest: release.digest,
    state: 'active',
    generation: 1,
    grantGeneration: 1,
    settingsRevision: 1,
    settings: { enabled: true },
    secrets: { apiKey: true },
    grantedActor: 'agent',
    grantedScopes: ['read'],
    grantedUses: [],
    createdBy: { type: 'user', id: 'admin' },
  };
  it('unlocks when the installation list is active before its detail query', async () => {
    vi.useFakeTimers();
    try {
      const detail = { ...installation, contributions: [] };
      vi.spyOn(api, 'extension')
        .mockResolvedValueOnce({ ...detail, state: 'installing' })
        .mockResolvedValue(detail);
      mount(
        <ExtensionSetup
          release={release}
          installation={installation}
          mode="bindings"
          onCancel={() => {}}
          onDone={() => {}}
        />,
      );
      await act(() => vi.advanceTimersByTimeAsync(50));
      expect(screen.getByText(/when the extension is active/)).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(2100));
      expect(screen.queryByText(/when the extension is active/)).toBeNull();
      expect(screen.getByText('No pending decisions')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([false, true])(
    'routes a Kapso return to the right WhatsApp page (installed=%s)',
    async (installed) => {
      window.history.replaceState(
        null,
        '',
        '/app/w/demo/extensions?whatsapp=refresh&status=completed&phone_number_id=fixture',
      );
      const replace = vi.spyOn(navigation, 'replace').mockImplementation(() => {});
      vi.spyOn(api, 'extensionCatalog').mockResolvedValue({ releases: [whatsAppRelease] });
      vi.spyOn(api, 'extensions').mockResolvedValue({
        installations: installed
          ? [{ ...installation, registrationId: WHATSAPP_REGISTRATION_ID }]
          : [],
      });
      mount(<ExtensionsPage />, true, true);
      const destination = installed ? installation.id : `new/${WHATSAPP_REGISTRATION_ID}`;
      await vi.waitFor(() =>
        expect(replace).toHaveBeenCalledWith(
          `/app/w/demo/extensions/${destination}?whatsapp=refresh`,
        ),
      );
    },
  );
  it('explains unavailable execution while keeping the provider connection separate', async () => {
    vi.spyOn(api, 'extensionCatalog').mockResolvedValue({ releases: [release] });
    vi.spyOn(api, 'extensions').mockResolvedValue({
      installations: [
        {
          ...installation,
          connectionHealth: 'ok',
          runtimeAvailability: { state: 'unavailable', code: 'release_unavailable' },
        },
      ],
    });
    router.params = { id: installation.id };
    mount(<ExtensionPage />);
    expect(await screen.findByText(/This extension can’t run right now/)).toBeTruthy();
    expect(screen.getByText('Needs attention')).toBeTruthy();
    expect(screen.getByText(/Pending work is saved/)).toBeTruthy();
    expect(screen.queryByText(/Needs attention:/)).toBeNull();
  });
  it('uses product names and decorative logos on installed and available cards', async () => {
    const granola = '9e427713-3c8a-4981-872c-c8db69703113';
    const exa = '9796c2c7-46f3-4006-8f35-059d5ef3553e';
    vi.spyOn(api, 'extensionCatalog').mockResolvedValue({
      releases: [
        { ...release, manifest: { ...release.manifest, universalId: granola, name: 'granola' } },
        {
          ...release,
          manifest: { ...release.manifest, universalId: exa, name: 'exa-enrichment' },
        },
      ],
    });
    vi.spyOn(api, 'extensions').mockResolvedValue({
      installations: [{ ...installation, registrationId: granola }],
    });
    mount(<ExtensionsPage />);

    const installedCard = await screen.findByRole('link', { name: /^Granola/ });
    expect(within(installedCard).getByText('Granola')).toBeTruthy();
    expect(installedCard.getAttribute('href')).toBe('/extensions/installation');
    expect(installedCard.querySelector('img[alt=""]')?.getAttribute('src')).toContain('granola');
    const setup = screen.getByRole('link', { name: 'Set up Exa Enrichment' });
    expect(setup.getAttribute('href')).toBe(`/extensions/new/${exa}`);
    expect(setup.closest('li')?.querySelector('img[alt=""]')?.getAttribute('src')).toContain('exa');
  });
  it.each([
    ['0ced3312-0fca-40da-aad8-3c0e43e764a7', 'resend-inbox', 'Resend Inbox', 'resend'],
    ['dc2031d7-eea9-49c8-9996-fe5b2721f8c6', 'treg', 'treg', 'treg'],
  ])('brands %s (%s) as %s with its logo', async (universalId, manifestName, name, logo) => {
    vi.spyOn(api, 'extensionCatalog').mockResolvedValue({
      releases: [
        { ...release, manifest: { ...release.manifest, universalId, name: manifestName } },
      ],
    });
    vi.spyOn(api, 'extensions').mockResolvedValue({ installations: [] });
    mount(<ExtensionsPage />);
    const setup = await screen.findByRole('link', { name: `Set up ${name}` });
    const icon = setup.closest('li')?.querySelector('img[alt=""]');
    expect(icon?.getAttribute('src')).toContain(logo);
  });

  it('says on the catalog card, before setup, that imported content is shared with the workspace', async () => {
    const source = {
      provider: 'fixture',
      identity: 'account' as const,
      verifyFunctionId: '5b0f5c1e-61d9-4d55-9a0e-6f0f0f6c0c01',
      syncFunctionIds: ['5b0f5c1e-61d9-4d55-9a0e-6f0f0f6c0c02'],
    } as unknown as NonNullable<Release['manifest']['source']>;
    vi.spyOn(api, 'extensionCatalog').mockResolvedValue({
      releases: [
        { ...release, manifest: { ...release.manifest, source, connection: 'member' } },
        {
          ...release,
          manifest: {
            ...release.manifest,
            universalId: '9796c2c7-46f3-4006-8f35-059d5ef3553e',
            name: 'exa-enrichment',
          },
        },
      ],
    });
    vi.spyOn(api, 'extensions').mockResolvedValue({ installations: [] });
    mount(<ExtensionsPage />);
    const card = (await screen.findByRole('link', { name: 'Set up Fixture' })).closest('li');
    const note = within(card as HTMLElement).getByText(
      'Each member connects their own Fixture account. What it imports from them is visible to everyone in this workspace.',
    );
    // Part of the card, not news: one per card must not each be a live region.
    expect(note.closest('[role="status"]')).toBeNull();
    // An extension that imports nothing has no such note.
    const exa = screen.getByRole('link', { name: 'Set up Exa Enrichment' }).closest('li');
    expect(within(exa as HTMLElement).queryByText(/visible to everyone/)).toBeNull();
  });
  it('lets the admin choose what happens to source deletions and shows the choice on review', async () => {
    const source = {
      provider: 'fixture',
      identity: 'account' as const,
    } as unknown as NonNullable<Release['manifest']['source']>;
    const sourced = {
      ...release,
      manifest: {
        ...release.manifest,
        source,
        onSourceDelete: 'retract' as const,
        settings: {
          onSourceDelete: {
            type: 'string' as const,
            label: 'Notes deleted in Fixture',
            secret: false,
            reconnect: false,
            required: true,
            default: 'retract',
            options: ['retract', 'keep'],
          },
        },
      },
    };
    const plan = vi.spyOn(api, 'previewExtension').mockResolvedValue(preview);
    mount(
      <ExtensionSetup release={sourced} mode="install" onCancel={() => {}} onDone={() => {}} />,
    );
    await userEvent.click(screen.getByRole('button', { name: /Notes deleted in Fixture/ }));
    await userEvent.click(await screen.findByRole('option', { name: 'Keep what was imported' }));
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));
    await vi.waitFor(() => expect(plan).toHaveBeenCalledTimes(1));
    expect(plan.mock.calls[0]?.[0].settings).toEqual({ onSourceDelete: 'keep' });
  });
  /**
   * The list and then the extension page, for an installation on 1.0.0 with
   * `version` also in the catalog and the upgrade the server reports.
   */
  async function showUpgrade(
    version: string,
    availableUpgrade?: typeof installation.availableUpgrade,
  ) {
    const newer = {
      ...release,
      digest: 'b'.repeat(64),
      manifest: { ...release.manifest, version },
    };
    vi.spyOn(api, 'extensionCatalog').mockResolvedValue({ releases: [newer, release] });
    vi.spyOn(api, 'extensions').mockResolvedValue({
      installations: [{ ...installation, connectionHealth: 'ok', availableUpgrade }],
    });
    mount(<ExtensionsPage />);
    const card = await screen.findByRole('link', { name: /Fixture/ });
    const listed = {
      card,
      badge: (text: string | RegExp) => within(card).queryByText(text),
    };
    return {
      ...listed,
      detail: async () => {
        cleanup();
        router.params = { id: installation.id };
        mount(<ExtensionPage />);
        expect(await screen.findByRole('button', { name: 'Runs' })).toBeTruthy();
      },
    };
  }
  const offer = { digest: 'b'.repeat(64) };

  it.each([
    {
      reason: 'input_required' as const,
      badge: 'Needs input',
      explanation: /Supply the required settings/,
    },
    {
      reason: 'ai_review_required' as const,
      badge: 'Update needs review',
      explanation: /Review the new AI access/,
    },
  ])('offers an update held for $reason', async ({ reason, badge, explanation }) => {
    const shown = await showUpgrade('1.0.10', {
      ...offer,
      version: '1.0.10',
      reason,
    });
    expect(shown.card.getAttribute('href')).toBe('/extensions/installation');
    expect(shown.badge(badge)).toBeTruthy();
    expect(screen.queryByRole('link', { name: /^Set up/ })).toBeNull();
    await shown.detail();
    const upgrade = screen.getByRole('link', { name: 'Upgrade to 1.0.10' });
    expect(upgrade.getAttribute('href')).toBe('/extensions/installation/upgrade');
    expect(screen.getByText(/Version 1\.0\.10 is waiting/)).toBeTruthy();
    expect(screen.getByText(explanation)).toBeTruthy();
  });
  it('shows no upgrade when the server reports none, even with a newer release in the catalog', async () => {
    // A newer release this server cannot run (not deployed): the server leaves it out.
    const shown = await showUpgrade('2.0.0');
    expect(shown.badge('Update available')).toBeNull();
    expect(shown.badge(/Upgrading/)).toBeNull();
    await shown.detail();
    expect(screen.queryByRole('link', { name: /^Upgrade to/ })).toBeNull();
    expect(screen.queryByText(/is available/)).toBeNull();
    expect(screen.queryByText(/Upgrading/)).toBeNull();
  });
  it('words a hold by an error code', async () => {
    const shown = await showUpgrade('1.0.1', {
      ...offer,
      version: '1.0.1',
      reason: 'upgrade_conflict',
    });
    await shown.detail();
    expect(screen.getByText(/conflicts with your workspace’s fields/)).toBeTruthy();
  });
  it('creates only selected app access, shows the returned key once and discards it when closing', async () => {
    const rawKey = 'rti_shown_once_only';
    vi.spyOn(api, 'extensionCredentials').mockResolvedValue({ credentials: [] });
    const issue = vi.spyOn(api, 'createExtensionKey').mockResolvedValue({
      id: 'credential',
      key: rawKey,
      prefix: 'rti_shown',
      generation: 1,
      scopes: ['read'],
      createdAt: '2026-11-11T10:00:00Z',
    });
    mount(<InstallationCredentials installation={installation} />);
    expect(screen.queryByDisplayValue(rawKey)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Create installation key' }));
    expect(await screen.findByDisplayValue(rawKey)).toBeTruthy();
    expect(issue).toHaveBeenCalledWith(installation.id, {
      expectedGeneration: 1,
      scopes: ['read'],
    });
    expect(screen.getByText('Copy this key now. It is shown only once.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByDisplayValue(rawKey)).toBeNull();
    expect(screen.getByRole('button', { name: 'Create installation key' })).toBeTruthy();
  });
  it('lists safe credential prefixes and explicitly revokes the selected app credential', async () => {
    vi.spyOn(api, 'extensionCredentials').mockResolvedValue({
      credentials: [
        {
          id: 'credential',
          kind: 'key',
          prefix: 'rti_visible',
          clientId: null,
          generation: 1,
          scopes: ['read'],
          createdAt: '2026-11-11T10:00:00Z',
          revokedAt: null,
          active: true,
        },
      ],
    });
    const revoke = vi.spyOn(api, 'revokeExtensionCredential').mockResolvedValue({ revoked: true });
    mount(<InstallationCredentials installation={installation} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke rti_visible' }));
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith(installation.id, 'credential'));
  });
  it('manages accounts-mode OAuth connections without offering installation keys', async () => {
    vi.spyOn(api, 'extensionCredentials').mockResolvedValue({
      credentials: [
        {
          id: 'oauth',
          kind: 'oauth',
          prefix: null,
          clientId: 'reviewed-client',
          generation: 1,
          scopes: ['read'],
          createdAt: '2026-11-11T10:00:00Z',
          revokedAt: null,
          active: true,
        },
      ],
    });
    const revoke = vi.spyOn(api, 'revokeExtensionCredential').mockResolvedValue({ revoked: true });
    mount(<InstallationCredentials installation={installation} keyMode={false} />);
    expect(screen.queryByRole('button', { name: 'Create installation key' })).toBeNull();
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke connection' }));
    expect(revoke).toHaveBeenCalledWith(installation.id, 'oauth');
  });
  it('keeps credential edits behind reconnect review and sends only staged references after human approval', async () => {
    vi.spyOn(api, 'stageExtensionSecret').mockResolvedValue({
      pendingSecretId: 'new-reference',
      installationId: installation.id,
      expiresAt: '2099-01-01T00:00:00Z',
    });
    const plan = vi.spyOn(api, 'previewExtension').mockResolvedValue({
      ...preview,
    });
    const reconnect = vi
      .spyOn(api, 'reconnectExtension')
      .mockResolvedValue({ ...installation, generation: 2, state: 'installing' });
    const update = vi.spyOn(api, 'updateExtensionSettings');
    mount(
      <ExtensionSetup
        release={release}
        installation={installation}
        mode="reconnect"
        onCancel={() => {}}
        onDone={() => {}}
      />,
    );
    await userEvent.type(screen.getByLabelText('API key (required)'), 'new-sensitive-key');
    await userEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    await vi.waitFor(() => expect(reconnect).toHaveBeenCalledOnce());
    expect(plan.mock.calls[0]?.[0]).toMatchObject({
      installationId: installation.id,
      reconnect: true,
      replaceSourceAccount: false,
      secretRefs: { apiKey: 'new-reference' },
    });
    expect(JSON.stringify(plan.mock.calls)).not.toContain('new-sensitive-key');
    await vi.waitFor(() => expect(reconnect).toHaveBeenCalledTimes(1));
    expect(update).not.toHaveBeenCalled();
    expect(JSON.stringify(reconnect.mock.calls)).not.toContain('new-sensitive-key');
  });
  it('submits missing input for the displayed release without reviewing its new grants', async () => {
    const apply = vi.spyOn(api, 'upgradeExtension').mockResolvedValue(installation);
    mount(
      <ExtensionSetup
        release={release}
        installation={installation}
        mode="upgrade"
        onCancel={() => {}}
        onDone={() => {}}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Apply update' }));
    await vi.waitFor(() =>
      expect(apply).toHaveBeenCalledWith(
        installation.id,
        expect.objectContaining({ releaseDigest: release.digest }),
      ),
    );
  });
  it.each([
    [
      'bindings_invalid',
      'Couldn’t save the destinations. Check your choices and the records affected.',
      'שמירת היעדים נכשלה. יש לבדוק את הבחירות ואת הרשומות המושפעות.',
      'Binding problem. Records: Acme · דנה.',
    ],
    [
      'invalid_settings',
      'Some settings aren’t valid. Check them and try again.',
      'חלק מההגדרות אינן תקינות. יש לבדוק אותן ולנסות שוב.',
      'Required setting missing: Enabled.',
    ],
  ])(
    'shows localized guidance and retained diagnostics for %s',
    async (code, english, hebrew, diagnostic) => {
      vi.spyOn(api, 'stageExtensionSecret').mockResolvedValue({
        pendingSecretId: 'opaque-reference',
        installationId: 'draft-installation',
        expiresAt: '2099-01-01T00:00:00Z',
      });
      vi.spyOn(api, 'previewExtension').mockRejectedValue(
        new RetainerApiError(422, code, diagnostic),
      );
      const { i18n } = mount(
        <ExtensionSetup release={release} mode="install" onCancel={() => {}} onDone={() => {}} />,
      );
      await userEvent.type(screen.getByLabelText('API key (required)'), 'local-fixture');
      await userEvent.click(screen.getByRole('button', { name: 'Install' }));
      expect(await screen.findByText(english)).toBeTruthy();
      act(() => i18n.activate('he'));
      expect(screen.getByText(hebrew)).toBeTruthy();
      const details = screen.getByText('פרטים טכניים').closest('details');
      expect(details?.open).toBe(false);
      await userEvent.click(screen.getByText('פרטים טכניים'));
      expect(details?.open).toBe(true);
      expect(within(details as HTMLElement).getByText(diagnostic)).toBeTruthy();
    },
  );

  it('stages secrets separately, shows the approval, and sends opaque references with a durable retry key', async () => {
    const stage = vi.spyOn(api, 'stageExtensionSecret').mockResolvedValue({
      pendingSecretId: 'opaque-reference',
      installationId: 'draft-installation',
      expiresAt: '2099-01-01T00:00:00Z',
    });
    const plan = vi.spyOn(api, 'previewExtension').mockResolvedValue(preview);
    const install = vi.spyOn(api, 'installExtension').mockRejectedValue(new Error('Try again'));
    const onDone = vi.fn();
    mount(<ExtensionSetup release={release} mode="install" onCancel={() => {}} onDone={onDone} />);
    await userEvent.type(screen.getByLabelText('API key (required)'), 'sensitive-fixture');
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));
    expect(
      await screen.findByText('Couldn’t confirm that worked. Check before trying again.'),
    ).toBeTruthy();
    expect(stage).toHaveBeenCalledWith(expect.objectContaining({ value: 'sensitive-fixture' }));
    expect(plan.mock.calls[0]?.[0]).toMatchObject({
      settings: { enabled: false },
      secretRefs: { apiKey: 'opaque-reference' },
    });
    expect(JSON.stringify(plan.mock.calls)).not.toContain('sensitive-fixture');
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));
    await vi.waitFor(() => expect(install).toHaveBeenCalledTimes(2));
    expect(install.mock.calls[0]?.[1]).toBe(install.mock.calls[1]?.[1]);
    expect(JSON.stringify(install.mock.calls)).not.toContain('sensitive-fixture');
    expect(onDone).not.toHaveBeenCalled();
  });
  it('shows the data-sharing description before approving an extension with no settings', async () => {
    const description =
      'Names, email addresses, domains and profile URLs sent in calls go to treg and its provider.';
    const treg: Release = {
      ...release,
      manifest: { ...release.manifest, name: 'treg', description, settings: {}, scopes: ['read'] },
    };
    vi.spyOn(api, 'previewExtension').mockResolvedValue(preview);
    const install = vi.spyOn(api, 'installExtension');
    mount(<ExtensionSetup release={treg} mode="install" onCancel={() => {}} onDone={() => {}} />);
    expect(await screen.findByRole('button', { name: 'Install' })).toBeTruthy();
    expect(screen.getByText(description)).toBeTruthy();
    expect(install).not.toHaveBeenCalled();
  });
  it('renders read-only catalog access without install controls for non-admins', async () => {
    vi.spyOn(api, 'extensionCatalog').mockResolvedValue({ releases: [release] });
    vi.spyOn(api, 'extensions').mockResolvedValue({ installations: [] });
    mount(<ExtensionsPage />, false);
    expect(await screen.findByText('A workspace admin can set up these extensions.')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /^Set up/ })).toBeNull();
  });
  it('walks the setup steps, goes back to edit, and opens the installation once approved', async () => {
    vi.spyOn(api, 'stageExtensionSecret').mockResolvedValue({
      pendingSecretId: 'opaque-reference',
      installationId: 'draft-installation',
      expiresAt: '2099-01-01T00:00:00Z',
    });
    const plan = vi.spyOn(api, 'previewExtension').mockResolvedValue(preview);
    vi.spyOn(api, 'installExtension').mockResolvedValue({ ...installation, id: 'installed' });
    const onDone = vi.fn(),
      onCancel = vi.fn();
    mount(<ExtensionSetup release={release} mode="install" onCancel={onCancel} onDone={onDone} />);
    await userEvent.type(screen.getByLabelText('API key (required)'), 'sensitive-fixture');
    await userEvent.click(screen.getByRole('button', { name: 'Install' }));
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledWith('installed'));
    expect(plan).toHaveBeenCalledOnce();
    expect(onCancel).not.toHaveBeenCalled();
  });
  it('asks before uninstalling from the extension page', async () => {
    vi.spyOn(api, 'extensionCatalog').mockResolvedValue({ releases: [release] });
    vi.spyOn(api, 'extensions').mockResolvedValue({ installations: [installation] });
    const uninstall = vi
      .spyOn(api, 'uninstallExtension')
      .mockResolvedValue({ ...installation, state: 'uninstalling' });
    router.params = { id: installation.id };
    mount(<ExtensionPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Extension actions' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Uninstall' }));
    const confirm = await screen.findByRole('dialog', { name: 'Uninstall Fixture?' });
    expect(uninstall).not.toHaveBeenCalled();
    await userEvent.click(within(confirm).getByRole('button', { name: 'Uninstall' }));
    await vi.waitFor(() => expect(uninstall).toHaveBeenCalledWith(installation.id));
    await vi.waitFor(() => expect(router.navigate).toHaveBeenCalledWith({ to: '/extensions' }));
  });
  it('says on the uninstall confirmation that member OAuth access is given up for a day', async () => {
    const member: Release = {
      ...release,
      manifest: {
        ...release.manifest,
        name: 'tamloot',
        connection: 'member',
        oauth: {
          verifierSetting: 'verifier',
          codeSetting: 'code',
          tokenSetting: 'tokens',
          revokeUrl: 'https://provider.example/apps',
        },
      },
    };
    const oauth = { ...installation, connectionMethods: ['oauth' as const] };
    vi.spyOn(api, 'extensionCatalog').mockResolvedValue({ releases: [member] });
    vi.spyOn(api, 'extensions').mockResolvedValue({ installations: [oauth] });
    vi.spyOn(api, 'extensionConnections').mockResolvedValue({ connections: [] });
    router.params = { id: installation.id };
    router.search = { connect: 'declined' };
    mount(<ExtensionPage />);
    // The return notice stays on the tab while the address drops `connect`.
    expect(
      await screen.findByText(
        "Tamloot isn't connected: the request was declined. You can try again.",
      ),
    ).toBeTruthy();
    await vi.waitFor(() =>
      expect(router.navigate).toHaveBeenCalledWith(expect.objectContaining({ replace: true })),
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Extension actions' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Uninstall' }));
    const confirm = await screen.findByRole('dialog', { name: 'Uninstall tamloot?' });
    expect(
      within(confirm).getByText(
        "Retainer will try for up to a day to give up each member's access in Tamloot. Members can check Tamloot's Connected apps.",
      ),
    ).toBeTruthy();
  });
  it('keeps the uninstall confirmation unchanged without OAuth', async () => {
    vi.spyOn(api, 'extensionCatalog').mockResolvedValue({ releases: [release] });
    vi.spyOn(api, 'extensions').mockResolvedValue({ installations: [installation] });
    router.params = { id: installation.id };
    mount(<ExtensionPage />);
    await userEvent.click(await screen.findByRole('button', { name: 'Extension actions' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Uninstall' }));
    const confirm = await screen.findByRole('dialog', { name: 'Uninstall Fixture?' });
    expect(within(confirm).queryByText(/Connected apps/)).toBeNull();
  });
  it('shows what Exa ran, how it started, and why the result had no changes', async () => {
    const exaRelease: Release = {
      ...release,
      manifest: { ...release.manifest, universalId: exaRegistrationId },
    };
    vi.spyOn(api, 'extensionCatalog').mockResolvedValue({ releases: [exaRelease] });
    vi.spyOn(api, 'extensions').mockResolvedValue({
      installations: [{ ...installation, registrationId: exaRegistrationId }],
    });
    const run = {
      id: 'run',
      functionId: 'function',
      functionName: 'enrichCompanyNow',
      triggerKind: 'recordButton',
      connectionId: null,
      status: 'succeeded',
      attempt: 1,
      generation: 1,
      releaseDigest: release.digest,
      code: 'nothing_to_fill',
      createdAt: '2026-11-27T10:00:00Z',
      updatedAt: '2026-11-27T10:00:05Z',
    };
    const failed = {
      ...run,
      id: 'older',
      functionName: null,
      triggerKind: 'change',
      status: 'failed',
      code: 'unexpected_error',
    };
    const history = vi.spyOn(api, 'extensionRuns').mockImplementation(async (_id, options) => ({
      runs: options?.status === 'failed' ? [failed] : options?.cursor ? [failed] : [run],
      nextCursor: options?.status || options?.cursor ? null : 'older-cursor',
    }));
    const inspection = vi.spyOn(api, 'inspectExtensionRun').mockResolvedValue({
      input: { trigger: 'recordButton', record: null, operation: null, changedFields: [] },
      output: { fields: [] },
      timing: { queueMs: 350, latestAttemptMs: 1400 },
    });
    const retry = vi.spyOn(api, 'retryExtensionRun').mockResolvedValue({
      id: failed.id,
      status: 'queued',
    });
    router.params = { id: installation.id };
    router.search = { tab: 'runs' };
    mount(<ExtensionPage />);

    const list = await screen.findByRole('list', { name: 'Extension runs' });
    const manual = within(list).getByRole('listitem');
    expect(within(manual).getByText('No mapped fields were eligible to fill.')).toBeTruthy();
    const details = manual.querySelector('details');
    expect(details?.open).toBe(false);
    expect(inspection).not.toHaveBeenCalled();
    expect(within(manual).getByText('Record button')).toBeTruthy();
    await userEvent.click(within(manual).getByText('Enrich company'));
    expect(details?.open).toBe(true);
    const input = await within(manual).findByText('Input');
    expect(input.closest('details')?.open).toBe(false);
    expect(within(manual).getByText('Output').closest('details')?.open).toBe(false);
    await userEvent.click(input);
    expect(input.closest('details')?.open).toBe(true);
    expect(within(manual).getByText('Record unavailable')).toBeTruthy();
    expect(within(manual).getByText('350 ms')).toBeTruthy();
    // The run's ID and result code are for Agent view.
    expect(within(manual).queryByText('Technical details')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Older runs' }));
    expect(await screen.findByText('Unexpected error')).toBeTruthy();
    expect(history).toHaveBeenLastCalledWith(
      installation.id,
      expect.objectContaining({ cursor: 'older-cursor' }),
    );
    const filter = screen.getByRole('group', { name: 'Filter by run status' });
    await userEvent.click(within(filter).getByRole('button', { name: 'Failed' }));
    expect(await screen.findByText('Unexpected error')).toBeTruthy();
    expect(history).toHaveBeenLastCalledWith(
      installation.id,
      expect.objectContaining({ status: 'failed' }),
    );
    expect(history.mock.lastCall?.[1]).not.toHaveProperty('cursor');
    await userEvent.click(screen.getByText('Record change'));
    await userEvent.click(screen.getByRole('button', { name: 'Retry run' }));
    expect(await screen.findByText('Run queued for retry.')).toBeTruthy();
    expect(retry).toHaveBeenCalledWith(installation.id, failed.id, expect.any(String));
  });

  it('shows a run’s technical details in Agent view', async () => {
    vi.spyOn(api, 'extensionCatalog').mockResolvedValue({ releases: [release] });
    vi.spyOn(api, 'extensions').mockResolvedValue({ installations: [installation] });
    vi.spyOn(api, 'extensionRuns').mockResolvedValue({
      runs: [
        {
          id: 'run-1',
          functionName: 'enrichCompanyNow',
          triggerKind: 'recordButton',
          status: 'succeeded',
          attempt: 1,
          code: 'nothing_to_fill',
          createdAt: '2026-11-27T10:00:00Z',
          updatedAt: '2026-11-27T10:00:05Z',
        },
      ],
      nextCursor: null,
    } as never);
    router.params = { id: installation.id };
    router.search = { tab: 'runs' };
    mount(<ExtensionPage />, true, false, undefined, 'agent');
    const list = await screen.findByRole('list', { name: 'Extension runs' });
    expect(within(list).getByText('Technical details')).toBeTruthy();
    expect(within(list).getByText('nothing_to_fill')).toBeTruthy();
    expect(within(list).getByRole('button', { name: 'Copy run ID' })).toBeTruthy();
  });
  it('saves settings on the Settings tab and sends credential changes to Reconnect', async () => {
    vi.spyOn(api, 'extensionCatalog').mockResolvedValue({ releases: [release] });
    const list = vi.spyOn(api, 'extensions').mockResolvedValue({ installations: [installation] });
    const update = vi.spyOn(api, 'updateExtensionSettings').mockImplementation(async () => {
      const saved = { ...installation, settings: { enabled: false }, settingsRevision: 2 };
      list.mockResolvedValue({ installations: [saved] });
      return saved;
    });
    router.params = { id: installation.id };
    router.search = { tab: 'settings' };
    mount(<ExtensionPage />);
    expect(((await screen.findByLabelText(/^API key/)) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByRole('link', { name: 'Change credentials' }).getAttribute('href')).toBe(
      '/extensions/installation/reconnect',
    );
    await userEvent.click(screen.getByLabelText(/^Enabled/));
    await userEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await vi.waitFor(() =>
      expect(update).toHaveBeenCalledWith(installation.id, {
        expectedRevision: 1,
        settings: { enabled: false },
      }),
    );
    // The form reloads from the new revision and still says it was saved.
    expect(await screen.findByText('Settings saved.')).toBeTruthy();
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(screen.getByText('Settings saved.')).toBeTruthy();
  });
});
