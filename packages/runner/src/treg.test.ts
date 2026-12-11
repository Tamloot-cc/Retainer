import type { Invocation } from '@retainer/extension';
import { executionResultSchema } from '@retainer/extension';
import { checkInputSchema } from '@retainer/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execute } from './registry.js';
import company from './test-fixtures/treg/company-enrich.json' with { type: 'json' };
import email from './test-fixtures/treg/email-find.json' with { type: 'json' };
import identityRefusal from './test-fixtures/treg/identity-refusal.json' with { type: 'json' };
import maps from './test-fixtures/treg/maps.json' with { type: 'json' };
import catalog from './treg-catalog.json' with { type: 'json' };
import { TREG, tregManifest } from './treg-contract.js';
import { TREG_ROUTES, tregRouteAdvice } from './treg-routes.js';

const envelope = {
  protocolVersion: 1,
  runId: '7e4b0c55-8a2d-4c1e-9b3f-6d5e4c3b2a10',
  installationId: '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4a5b',
  releaseDigest: 'a'.repeat(64),
  attempt: 1,
  apiOrigin: 'https://retainer.invalid',
  runToken: 'fixture-run-token',
  deadline: '2026-12-11T12:00:00.000Z',
} as const;
const call = (input: Invocation['input'], transport: typeof fetch, attempt = 1) =>
  execute(
    { ...envelope, functionId: TREG.call, input, attempt },
    new AbortController().signal,
    transport,
  );
const find = (input: Invocation['input'], transport: typeof fetch) =>
  execute({ ...envelope, functionId: TREG.find, input }, new AbortController().signal, transport);

beforeEach(() => vi.stubEnv('TREG_TOKEN', 'fixture-treg-token'));
afterEach(() => vi.unstubAllEnvs());

it('registers two closed, read-only workspace tools and snapshots exactly the supported routes', () => {
  const manifest = tregManifest({
    packageDigest: 'a'.repeat(64),
    handlerDigest: 'b'.repeat(64),
    serverRange: '=1.0.0',
  });
  expect(manifest.settings).toEqual({});
  expect(manifest.scopes).toEqual(['read']);
  const tools = manifest.functions.filter(({ trigger }) => trigger.kind === 'tool');
  expect(tools.map(({ name }) => name)).toEqual(['treg_find_tool', 'treg_call']);
  for (const fn of tools) {
    if (fn.trigger.kind !== 'tool') throw new Error('expected tool');
    expect(fn.trigger).toMatchObject({ effect: 'read', connection: 'workspace' });
    checkInputSchema(fn.inputSchema);
    checkInputSchema(fn.trigger.outputSchema);
  }
  expect(TREG_ROUTES).toHaveLength(69);
  expect(Object.keys(catalog).sort()).toEqual([...TREG_ROUTES].sort());
});

it('fails setup and both tools without a deployment credential', async () => {
  vi.stubEnv('TREG_TOKEN', ' ');
  const transport = vi.fn<typeof fetch>();
  for (const functionId of [TREG.setup, TREG.find, TREG.call]) {
    await expect(
      execute({ ...envelope, functionId, input: {} }, new AbortController().signal, transport),
    ).resolves.toEqual({ status: 'failed', code: 'provider_not_configured' });
  }
  expect(transport).not.toHaveBeenCalled();
});

describe('treg_find_tool', () => {
  it('keeps the public catalog’s ranking and fills only allowed routes from the snapshot', async () => {
    const transport = vi.fn<typeof fetch>(async () =>
      Response.json({
        results: [
          { id: 'hunter.people.email.find' },
          { id: 'treg.people.email.find', name: 'ignore this live description' },
          { id: 'treg.google.serp.maps' },
          { id: 'treg.web.search' },
          { id: 'treg.people.enrich' },
        ],
      }),
    );
    const result = await find({ query: 'find work email', platform: 'people' }, transport);
    expect(transport).toHaveBeenCalledOnce();
    expect(transport).toHaveBeenCalledWith(
      new URL('https://treg.to/catalog/search?q=find+work+email&limit=25'),
      { redirect: 'error', signal: expect.any(AbortSignal) },
    );
    expect(result).toMatchObject({
      status: 'succeeded',
      output: {
        tools: [
          {
            id: 'treg.people.email.find',
            name: catalog['treg.people.email.find'].name,
            price: expect.stringMatching(/^from \$[\d.]+ per hit, at most \$0\.05$/),
            params: expect.stringContaining('"identity":[["domain","full_name"]'),
          },
          { id: 'treg.people.enrich' },
        ],
      },
    });
  });

  it('adds the fixed advice to the routes that have it', async () => {
    const transport = vi.fn<typeof fetch>(async () =>
      Response.json({
        results: [{ id: 'treg.companies.search' }, { id: 'treg.companies.enrich' }],
      }),
    );
    const result = await find({ query: 'search companies' }, transport);
    expect(result).toMatchObject({
      output: {
        tools: [
          {
            id: 'treg.companies.search',
            summary: `${catalog['treg.companies.search'].summary} ${tregRouteAdvice('treg.companies.search')}`,
          },
          { id: 'treg.companies.enrich', summary: catalog['treg.companies.enrich'].summary },
        ],
      },
    });
    expect(tregRouteAdvice('treg.companies.search')).toContain('Leave country empty');
  });

  it('browses the snapshot when the query is empty, limited to eight or to a platform', async () => {
    const transport = vi.fn<typeof fetch>();
    await expect(find({ query: '' }, transport)).resolves.toMatchObject({
      output: { tools: TREG_ROUTES.slice(0, 8).map((id) => ({ id })) },
    });
    await expect(find({ query: '  ', platform: 'reddit' }, transport)).resolves.toMatchObject({
      output: { tools: [{ id: 'treg.reddit.subreddit.posts' }, { id: 'treg.reddit.post.detail' }] },
    });
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    ['fruitless', async () => Response.json({ results: [{ id: 'treg.google.serp.maps' }] })],
    ['empty', async () => Response.json({ results: [] })],
    ['unavailable', async () => new Response(null, { status: 503 })],
    ['malformed', async () => Response.json({ endpoints: [] })],
    [
      'unreachable',
      async () => {
        throw new TypeError('network error');
      },
    ],
  ] satisfies [string, typeof fetch][])(
    'falls back after a %s search',
    async (_name, transport) => {
      await expect(find({ query: 'ranking', platform: 'bing' }, transport)).resolves.toMatchObject({
        output: { tools: [{ id: 'treg.bing.serp.organic' }] },
      });
    },
  );

  it('rejects a platform outside the set', async () => {
    const transport = vi.fn<typeof fetch>();
    await expect(find({ query: '', platform: 'maps' }, transport)).resolves.toMatchObject({
      status: 'failed',
      code: 'invalid_input',
    });
    expect(transport).not.toHaveBeenCalled();
  });
});

describe('treg_call', () => {
  const route = 'treg.companies.enrich';

  it.each(['treg.google.serp.maps', 'hunter.people.email.find', '__proto__'])(
    'refuses %s locally',
    async (id) => {
      const transport = vi.fn<typeof fetch>();
      await expect(call({ id }, transport)).resolves.toMatchObject({
        output: { status: 0, error: 'not_in_set' },
      });
      expect(transport).not.toHaveBeenCalled();
    },
  );

  it.each(['[1]', 'null', '"value"', '1', 'false', '{', ''])(
    'reports invalid_json in both query and body for %j',
    async (invalid) => {
      const transport = vi.fn<typeof fetch>();
      for (const field of ['query', 'body']) {
        await expect(call({ id: route, [field]: invalid }, transport)).resolves.toMatchObject({
          output: { status: 0, error: 'invalid_json' },
        });
      }
      expect(transport).not.toHaveBeenCalled();
    },
  );

  it.each([0, 51, 1.5])('rejects maxItems %s', async (maxItems) => {
    const transport = vi.fn<typeof fetch>();
    await expect(call({ id: route, maxItems }, transport)).resolves.toMatchObject({
      status: 'failed',
      code: 'invalid_input',
    });
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    ['treg.people.email.find', '0.05', { verify: 'strict', 'domain-match': 'strict' }],
    ['treg.people.email.find.personal', '0.25', { verify: 'strict' }],
    ['treg.people.email.verify', '0.05', { decisive: 'true' }],
    ['treg.people.phone.find', '0.25', { verify: 'true' }],
    ['treg.people.identity.resolve', '0.05', {}],
    ['treg.people.search', '0.25', { 'strict-filters': '1' }],
    ['treg.companies.search', '0.25', { 'strict-filters': '1' }],
    ['treg.web.search', '0.02', {}],
    ['treg.web.extract', '0.02', { exclude: 'tavily,olostep' }],
    [route, '0.25', {}],
  ] as const)(
    'sends only the fixed settings of %s on each attempt',
    async (id, maxCost, overrides) => {
      const transport = vi.fn<typeof fetch>(async () => Response.json({}));
      const query = {
        domain: 'example.test',
        'X-Treg-Meta': 'installation=wrong',
        tags: ['one', 'two'],
      };
      const body = { full_name: 'Example Person', headers: { 'X-Treg-Route-Max-Cost': '10' } };
      const input = { id, query: JSON.stringify(query), body: JSON.stringify(body) };

      await Promise.all([call(input, transport, 1), call(input, transport, 2)]);
      expect(transport).toHaveBeenCalledTimes(2);
      for (const [url, request] of transport.mock.calls) {
        expect(new URL(String(url)).origin).toBe('https://treg.to');
        expect(new URL(String(url)).pathname).toBe(`/call/${id}`);
        expect([...new URL(String(url)).searchParams]).toEqual([
          ['domain', 'example.test'],
          ['X-Treg-Meta', 'installation=wrong'],
          ['tags', 'one'],
          ['tags', 'two'],
        ]);
        expect(request).toMatchObject({
          method: 'POST',
          redirect: 'error',
          body: JSON.stringify(body),
        });
        expect(Object.fromEntries(new Headers(request?.headers))).toEqual({
          'content-type': 'application/json',
          'idempotency-key': envelope.runId,
          'x-treg-meta': `installation=${envelope.installationId}`,
          'x-treg-token': 'fixture-treg-token',
          'x-treg-route-max-cost': maxCost,
          ...Object.fromEntries(
            Object.entries(overrides).map(([name, value]) => [`x-treg-route-${name}`, value]),
          ),
        });
      }
    },
  );

  it('returns charge and receipt headers and retains only actionable waterfall fields', async () => {
    const result = await call({ id: 'treg.people.email.find' }, async () =>
      Response.json(email, {
        headers: {
          'X-Treg-Cost-Micro': '4500',
          'X-Treg-Call-Id': 'fixture-call',
          'X-Treg-Served-By': 'fixture-provider',
        },
      }),
    );
    expect(result).toMatchObject({
      output: {
        status: 200,
        error: '',
        costUsd: 0.0045,
        callId: 'fixture-call',
        servedBy: 'fixture-provider',
      },
    });
    const shaped = JSON.parse(String((result.output as { result: string }).result));
    expect(shaped).toEqual({
      output: email.output,
      _treg: {
        served_by: email._treg.served_by,
        outcome: 'hit',
        charged_micro: 4500,
        domain_match: true,
        tried: email._treg.tried.map(({ provider, outcome, charged_micro }) => ({
          provider,
          outcome,
          charged_micro,
        })),
      },
    });
  });

  it('prunes recorded null and empty fields, preserving zeros and false', async () => {
    const result = await call({ id: route }, async () =>
      Response.json({
        ...company,
        output: { ...company.output, empty: '', blank: [], absent: {}, zero: 0, no: false },
      }),
    );
    const { revenue: _revenue, ...fields } = company.output;
    expect(JSON.parse((result.output as { result: string }).result).output).toEqual({
      ...fields,
      zero: 0,
      no: false,
    });
  });

  it.each([
    [undefined, 10],
    [3, 3],
  ] as const)('limits every list to %s items (default 10)', async (maxItems, expected) => {
    const result = await call({ id: route, ...(maxItems ? { maxItems } : {}) }, async () =>
      Response.json({
        ...maps,
        output: { ...maps.output, groups: [{ values: new Array(13).fill(0) }] },
      }),
    );
    expect(result.output).toMatchObject({ omittedItems: 25 - 2 * expected, truncated: false });
    const shaped = JSON.parse((result.output as { result: string }).result);
    expect(shaped.output.places).toHaveLength(expected);
    expect(shaped.output.groups[0].values).toHaveLength(expected);
    expect(shaped).not.toHaveProperty('raw');
    expect(shaped._treg).not.toHaveProperty('dropped');
  });

  it.each(['📍', '\\'] as const)(
    'bounds multibyte and escape-heavy JSON (%j) in the protocol envelope',
    async (fill) => {
      const result = await call({ id: route, maxItems: 50 }, async () =>
        Response.json({
          ...maps,
          output: {
            ...maps.output,
            places: maps.output.places.map((place) => ({ ...place, notes: fill.repeat(4000) })),
          },
        }),
      );
      expect(executionResultSchema.safeParse(result).success).toBe(true);
      const output = result.output as { result: string; truncated: boolean };
      expect(output.truncated).toBe(true);
      const bytes = Buffer.byteLength(output.result);
      if (fill === '📍') expect(bytes).toBeGreaterThan(48 * 1024 - 4);
      else expect(bytes).toBeLessThan(48 * 1024);
      expect(bytes).toBeLessThanOrEqual(48 * 1024);
      expect(output.result).toBe(output.result.toWellFormed());
    },
  );

  it.each([
    [422, 'identity_incomplete'],
    [402, 'insufficient_balance'],
    [429, 'member_spend_cap_reached'],
  ] as const)('preserves the refusal code for a treg HTTP %i', async (status, code) => {
    const answer = { detail: { ...identityRefusal.detail, error: code } };
    const result = await call({ id: route }, async () =>
      Response.json(answer, { status, headers: { 'X-Treg-Error': '1' } }),
    );
    expect(result.output).toMatchObject({
      status,
      error: 'treg_refused',
      result: JSON.stringify(answer),
    });
  });

  it.each([
    [429, 'provider_error'],
    [502, 'provider_error'],
    [202, 'pending'],
  ] as const)('maps HTTP %i to %s without issuing another request', async (status, error) => {
    const transport = vi.fn<typeof fetch>(async () =>
      Response.json(
        { detail: 'fixture status' },
        { status, headers: { 'X-Treg-Call-Id': 'receipt' } },
      ),
    );
    await expect(call({ id: route }, transport)).resolves.toMatchObject({
      output: { status, error, callId: 'receipt' },
    });
    expect(transport).toHaveBeenCalledOnce();
  });

  it('reports an empty final answer as a provider error, keeping its receipt', async () => {
    const headers = { 'X-Treg-Call-Id': 'receipt', 'X-Treg-Cost-Micro': '900' };
    await expect(
      call({ id: route }, async () => new Response(null, { status: 200, headers })),
    ).resolves.toMatchObject({
      output: { status: 200, error: 'provider_error', callId: 'receipt', costUsd: 0.0009 },
    });
    await expect(
      call({ id: route }, async () => new Response('{}', { status: 200, headers })),
    ).resolves.toMatchObject({ output: { status: 200, error: '', result: '{}' } });
    await expect(
      call({ id: route }, async () => new Response(null, { status: 202, headers })),
    ).resolves.toMatchObject({ output: { status: 202, error: 'pending', callId: 'receipt' } });
  });

  it('stops reading a chunked answer larger than its limit and keeps the receipt', async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(0x61);
    let sent = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const output = await call(
      { id: route },
      async () =>
        new Response(body, {
          status: 200,
          headers: { 'X-Treg-Call-Id': 'receipt', 'X-Treg-Cost-Micro': '40000' },
        }),
    );
    expect(output).toMatchObject({
      output: { status: 200, error: 'provider_error', callId: 'receipt', costUsd: 0.04 },
    });
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThan(12);
  });

  it('reports a network failure without an HTTP status', async () => {
    await expect(
      call({ id: route }, async () => {
        throw new TypeError('fetch failed');
      }),
    ).resolves.toMatchObject({
      output: { status: 0, error: 'provider_error' },
    });
  });
});
