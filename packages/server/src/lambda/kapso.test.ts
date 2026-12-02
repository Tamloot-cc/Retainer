import { describe, expect, it, vi } from 'vitest';
import {
  directKapsoTransport,
  KAPSO_REQUEST_TIMEOUT_MS,
  type KapsoProvider,
  type KapsoTransport,
} from '../sources/kapso.js';
import { serveKapso } from './kapso.js';
import { hostedKapso } from './kapso-client.js';

const origin = 'https://retainer.test';
const sendPath = '/meta/whatsapp/v24.0/12345/messages';
const phone = '+14155550100';
const attempt = '451e9205-d57c-4fb9-a61b-f5ad232a50a1';
const redirect = `${origin}/app/w/fixture/extensions?whatsapp=refresh`;

function fixture(transport: KapsoTransport) {
  const invoke = vi.fn(async (_functionName: string, payload: Uint8Array) => {
    const result = await serveKapso(JSON.parse(Buffer.from(payload).toString()), origin, transport);
    return { StatusCode: 200, Payload: Buffer.from(JSON.stringify(result)) };
  });
  return { provider: hostedKapso('kapso-egress', invoke), invoke };
}

function client(provider: KapsoProvider) {
  const resolved = provider();
  if (!resolved) throw new Error('Expected a configured provider.');
  return resolved;
}

describe('hosted Kapso egress', () => {
  it('leaves the hosted adapter unavailable without an invocation target', () => {
    const invoke = vi.fn();
    expect(hostedKapso(undefined, invoke)()).toBeUndefined();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('forwards the reviewed setup and send operations through the selected target', async () => {
    const upstream = vi.fn<KapsoTransport>(async ({ method, path }) => {
      if (path === '/platform/v1/customers' && method === 'POST')
        return { status: 201, payload: { data: { id: 'customer-fixture' } } };
      if (path.startsWith('/platform/v1/customers?')) return { status: 200, payload: { data: [] } };
      if (path === '/platform/v1/customers/customer-fixture/setup_links')
        return {
          status: 201,
          payload: {
            data: { id: 'link-fixture', url: 'https://app.kapso.ai/setup', status: 'active' },
          },
        };
      if (path === sendPath)
        return { status: 200, payload: { messages: [{ id: 'wamid.fixture' }] } };
      throw new Error('Unexpected provider operation.');
    });
    const { provider, invoke } = fixture(upstream);
    const kapso = client(provider);
    await expect(kapso.customer(attempt)).resolves.toBe('customer-fixture');
    await expect(kapso.createLink('customer-fixture', redirect)).resolves.toMatchObject({
      id: 'link-fixture',
    });
    await expect(kapso.send('12345', phone, 'Fixture reply')).resolves.toBe('wamid.fixture');
    expect(invoke.mock.calls.map(([functionName]) => functionName)).toEqual(
      Array(4).fill('kapso-egress'),
    );
    expect(upstream).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: 'POST',
        path: sendPath,
        body: expect.objectContaining({ to: '14155550100' }),
      }),
    );
  });

  it('restricts egress to reviewed provider operations and callbacks on the public origin', async () => {
    const upstream = vi.fn<KapsoTransport>();
    const kapso = client(fixture(upstream).provider);
    await expect(
      kapso.createLink(
        'customer-fixture',
        'https://other.test/app/w/fixture/extensions?whatsapp=refresh',
      ),
    ).rejects.toMatchObject({ status: 0 });
    await expect(
      serveKapso(
        {
          protocolVersion: 1,
          deadlineAt: Date.now() + KAPSO_REQUEST_TIMEOUT_MS,
          method: 'GET',
          path: '//other.test/platform/v1/whatsapp/messages',
        },
        origin,
        upstream,
      ),
    ).resolves.toEqual({ status: 0, payload: null });
    await expect(
      serveKapso(
        {
          protocolVersion: 1,
          deadlineAt: Date.now() + KAPSO_REQUEST_TIMEOUT_MS,
          method: 'DELETE',
          path: '/platform/v1/customers/12345',
        },
        origin,
        upstream,
      ),
    ).resolves.toEqual({ status: 0, payload: null });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('only allows revocation when patching a customer setup link', async () => {
    const upstream = vi.fn<KapsoTransport>().mockResolvedValue({ status: 200, payload: null });
    const kapso = client(fixture(upstream).provider);
    const path = '/platform/v1/customers/customer-fixture/setup_links/link-fixture';
    await kapso.revokeSetupLink('customer-fixture', 'link-fixture');
    expect(upstream).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        method: 'PATCH',
        path,
        body: { setup_link: { status: 'revoked' } },
      }),
    );
    await expect(
      serveKapso(
        {
          protocolVersion: 1,
          deadlineAt: Date.now() + KAPSO_REQUEST_TIMEOUT_MS,
          method: 'PATCH',
          path,
          body: { setup_link: { status: 'revoked', allowed_connection_types: ['dedicated'] } },
        },
        origin,
        upstream,
      ),
    ).resolves.toEqual({ status: 0, payload: null });
    expect(upstream).toHaveBeenCalledOnce();
  });

  it('serves webhook setup and cleanup and keeps polling scoped to the phone', async () => {
    const listing = '/platform/v1/whatsapp/messages?phone_number_id=12345&limit=25&after=cursor';
    const phonePath = '/platform/v1/whatsapp/phone_numbers/12345';
    const hookPath = `${phonePath}/webhooks`;
    const callback = `${origin}/extensions/hooks/installations/${attempt}/messages`;
    const signingSecret = 'a'.repeat(64);
    const upstream = vi.fn<KapsoTransport>(async ({ method, path }) => {
      if (method === 'GET' && (path === hookPath || path === listing))
        return { status: 200, payload: { data: [] } };
      if (method === 'POST' && path === hookPath)
        return {
          status: 201,
          payload: {
            data: {
              id: 'hook-fixture',
              url: callback,
              active: true,
              buffer_enabled: false,
              project_id: 'project-fixture',
              phone_number_id: '12345',
              events: [
                'whatsapp.message.received',
                'whatsapp.message.sent',
                'whatsapp.message.failed',
              ],
            },
          },
        };
      if (method === 'DELETE' && (path === `${hookPath}/hook-fixture` || path === phonePath))
        return { status: 204, payload: null };
      throw new Error('Unexpected provider operation.');
    });
    const provider = client(fixture(upstream).provider);
    await expect(
      provider.ensureSubscription('12345', callback, signingSecret),
    ).resolves.toMatchObject({
      id: 'hook-fixture',
    });
    await expect(provider.list('12345', 'cursor')).resolves.toEqual({ data: [] });
    await provider.removeSubscription('12345', 'hook-fixture');
    await provider.release('12345');
    expect(upstream.mock.calls.map(([request]) => request.path)).toEqual([
      hookPath,
      hookPath,
      listing,
      `${hookPath}/hook-fixture`,
      phonePath,
    ]);
  });

  it('reuses and removes an exact phone callback when listing omits a known project', async () => {
    const hookPath = '/platform/v1/whatsapp/phone_numbers/12345/webhooks';
    const callback = `${origin}/extensions/hooks/installations/${attempt}/messages`;
    const signingSecret = 'a'.repeat(64);
    const hook = {
      id: 'hook-fixture',
      url: callback,
      active: true,
      buffer_enabled: false,
      secret_key: signingSecret,
      phone_number_id: '12345',
      events: ['whatsapp.message.received', 'whatsapp.message.sent', 'whatsapp.message.failed'],
    };
    let installed = false;
    let listedProject: string | undefined;
    const upstream = vi.fn<KapsoTransport>(async ({ method, path }) => {
      if (method === 'GET' && path === hookPath)
        return {
          status: 200,
          payload: { data: installed ? [{ ...hook, project_id: listedProject }] : [] },
        };
      if (method === 'POST' && path === hookPath) {
        installed = true;
        return { status: 201, payload: { data: { ...hook, project_id: 'project-fixture' } } };
      }
      if (method === 'DELETE' && path === `${hookPath}/${hook.id}`)
        return { status: 204, payload: null };
      throw new Error('Unexpected provider operation.');
    });
    const provider = client(fixture(upstream).provider);
    const first = await provider.ensureSubscription('12345', callback, signingSecret);
    expect(first.project_id).toBe('project-fixture');
    await expect(
      provider.ensureSubscription('12345', callback, signingSecret, first.project_id ?? undefined),
    ).resolves.toMatchObject({ id: hook.id });
    listedProject = 'other-project';
    await expect(
      provider.ensureSubscription('12345', callback, signingSecret, 'project-fixture'),
    ).rejects.toMatchObject({ status: 0 });
    await expect(
      provider.removeCallback('12345', callback, 'project-fixture'),
    ).rejects.toMatchObject({ status: 0 });
    listedProject = undefined;
    await provider.removeCallback('12345', callback, 'project-fixture');
    expect(upstream.mock.calls.map(([request]) => request.method)).toEqual([
      'GET',
      'POST',
      'GET',
      'GET',
      'GET',
      'GET',
      'DELETE',
    ]);
  });

  it('preserves a definite provider rejection needed to reconcile the send', async () => {
    const upstream = vi.fn<KapsoTransport>().mockResolvedValue({
      status: 400,
      payload: { error: { code: 131047, message: 'Provider diagnostics' } },
    });
    const { provider, invoke } = fixture(upstream);
    await expect(client(provider).send('12345', phone, 'Fixture reply')).rejects.toMatchObject({
      status: 400,
      providerCode: 131047,
    });
    const response = await invoke.mock.results[0]?.value;
    expect(Buffer.from(response?.Payload ?? []).toString()).not.toContain('Provider diagnostics');
  });

  it('treats a lost invocation result as unknown and issues only one send', async () => {
    const invoke = vi.fn().mockRejectedValue(new Error('Response lost'));
    const kapso = client(hostedKapso('kapso-egress', invoke));
    await expect(kapso.send('12345', phone, 'Fixture reply')).rejects.toMatchObject({ status: 0 });
    expect(invoke).toHaveBeenCalledOnce();
  });

  it('refuses a send when the invocation reaches the handler after the caller deadline', async () => {
    const startedAt = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
    let queued: unknown;
    const invoke = vi.fn(async (_functionName: string, payload: Uint8Array) => {
      queued = JSON.parse(Buffer.from(payload).toString());
      throw new Error('Caller stopped waiting');
    });
    const upstream = vi.fn<KapsoTransport>();
    try {
      await expect(
        client(hostedKapso('kapso-egress', invoke)).send('12345', phone, 'Fixture reply'),
      ).rejects.toMatchObject({ status: 0 });
      expect(queued).toMatchObject({ deadlineAt: startedAt + KAPSO_REQUEST_TIMEOUT_MS });
      clock.mockReturnValue(startedAt + KAPSO_REQUEST_TIMEOUT_MS + 1);
      await expect(serveKapso(queued, origin, upstream)).resolves.toEqual({
        status: 0,
        payload: null,
      });
      expect(upstream).not.toHaveBeenCalled();
      expect(invoke).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
    }
  });

  it('bounds provider I/O by the remaining caller deadline', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ messages: [{ id: 'wamid.fixture' }] }));
    const transport = directKapsoTransport('fixture-key', fetcher);
    const request = {
      protocolVersion: 1,
      deadlineAt: now + 100,
      method: 'POST',
      path: sendPath,
      body: {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: '14155550100',
        type: 'text',
        text: { body: 'Fixture reply', preview_url: false },
      },
    };
    try {
      await expect(serveKapso(request, origin, transport)).resolves.toMatchObject({ status: 200 });
      expect(timeout).toHaveBeenLastCalledWith(100);
      expect(fetcher).toHaveBeenCalledOnce();
    } finally {
      timeout.mockRestore();
      clock.mockRestore();
    }
  });
});
