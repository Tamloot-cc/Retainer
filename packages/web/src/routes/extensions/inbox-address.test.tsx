import {
  RESEND_INBOX_REGISTRATION_ID,
  type SchemaDescription,
  type Session,
} from '@retainer/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, WorkspaceContext } from '../../api/client.js';
import { renderLocalized } from '../../test-render.js';
import { InboxAddressCard, InboxAddressField } from './inbox-address.js';
import type { Installation } from './model.js';

const domain = 'inbox.example.com';
const installation = {
  id: 'installation',
  registrationId: RESEND_INBOX_REGISTRATION_ID,
  state: 'active',
  settingsRevision: 3,
  settings: { address: `acme@${domain}`, createPeople: 'never' },
  lastError: null,
} as unknown as Installation;
const mount = (element: React.ReactNode, admin = true) =>
  renderLocalized(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <WorkspaceContext.Provider
        value={{
          session: {
            actor: { type: 'user', id: 'admin' },
            scopes: admin ? ['admin'] : ['read'],
            workspace: { id: 'workspace' },
          } as Session,
          schema: { objects: [] } as unknown as SchemaDescription,
        }}
      >
        {element}
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
afterEach(() => vi.restoreAllMocks());

/** Answers like the server: `billing` is refused, and `acme` is suggested. */
const checks = () =>
  vi
    .spyOn(api, 'checkInboxAddress')
    .mockImplementation(async (name) =>
      name === undefined
        ? { domain, address: `acme@${domain}`, available: true }
        : name === 'billing'
          ? { domain, address: `billing@${domain}`, available: false, reason: 'unavailable' }
          : { domain, address: `${name}@${domain}`, available: true },
    );

describe('InboxAddressField', () => {
  it('starts with the suggestion, checks after typing stops and reports the full address', async () => {
    const check = checks();
    const onChange = vi.fn();
    mount(<InboxAddressField onChange={onChange} />);
    const field = (await screen.findByLabelText('Email address (required)')) as HTMLInputElement;
    expect(field.value).toBe('acme');
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(`acme@${domain}`));
    await userEvent.clear(field);
    expect(onChange).toHaveBeenLastCalledWith('');
    await userEvent.type(field, 'Billing');
    expect(await screen.findByText('Not available')).toBeTruthy();
    expect(onChange).toHaveBeenLastCalledWith(`billing@${domain}`);
    // Not a request per key.
    expect(check.mock.calls.filter(([name]) => name && 'billing'.startsWith(name))).toHaveLength(1);
  });

  it('still lets a person save when the check fails', async () => {
    vi.spyOn(api, 'checkInboxAddress').mockImplementation(async (name) => {
      if (name !== undefined) throw new Error('rate limited');
      return { domain, address: null, available: false };
    });
    const onChange = vi.fn();
    mount(<InboxAddressField onChange={onChange} />);
    const field = await screen.findByLabelText('Email address (required)');
    expect((field as HTMLInputElement).value).toBe('');
    await userEvent.type(field, 'acme');
    expect(await screen.findByText(/Couldn’t check this name/)).toBeTruthy();
    expect(onChange).toHaveBeenLastCalledWith(`acme@${domain}`);
  });
});

describe('InboxAddressCard', () => {
  it('shows every member the address with a copy button', () => {
    mount(<InboxAddressCard installation={installation} />, false);
    expect(screen.getByText(`acme@${domain}`).getAttribute('dir')).toBe('ltr');
    expect(screen.getByRole('button', { name: 'Copy email address' })).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('says mail waits for setup when it was disabled before the first setup', () => {
    const disabled = { ...installation, state: 'disabled' } as Installation;
    const note = 'It receives mail once setup finishes.';
    const { unmount } = mount(
      <InboxAddressCard installation={{ ...disabled, connectionHealth: 'needs_reconnect' }} />,
    );
    expect(screen.getByText(note)).toBeTruthy();
    unmount();
    mount(<InboxAddressCard installation={{ ...disabled, connectionHealth: 'ok' }} />);
    expect(screen.queryByText(note)).toBeNull();
  });

  const refused = {
    ...installation,
    state: 'setup_failed',
    lastError: 'address_taken',
  } as Installation;
  it('asks an admin for another name after Resend refused the first', async () => {
    checks();
    const update = vi.spyOn(api, 'updateExtensionSettings').mockResolvedValue(installation);
    mount(<InboxAddressCard installation={refused} />);
    const field = await screen.findByLabelText('Email address (required)');
    await userEvent.clear(field);
    await userEvent.type(field, 'acme-clinic');
    await userEvent.click(screen.getByRole('button', { name: 'Save address' }));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith('installation', {
        expectedRevision: 3,
        settings: { address: `acme-clinic@${domain}`, createPeople: 'never' },
      }),
    );
  });

  it('tells a member that an admin can choose another name', () => {
    mount(<InboxAddressCard installation={refused} />, false);
    expect(screen.getByText(/A workspace admin can choose another name\./)).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});
