import { describe, expect, it } from 'vitest';
import {
  RetainerAccountClient,
  RetainerApiError,
  RetainerClient,
  RetainerNetworkError,
  RetainerUnsupportedFeatureError,
} from './index.js';

describe('automation authoring compatibility', () => {
  const path = '/v1/automations/capabilities';
  const input = {
    intent: 'cancel',
    requestId: '11111111-1111-4111-8111-111111111111',
    expectedRevision: '22222222-2222-4222-8222-222222222222',
    idempotencyKey: 'cancel-fixture',
  } as const;
  const errorResponse = (status: number, code: string, message: string) =>
    Response.json({ error: { code, message } }, { status });

  it.each([
    () => errorResponse(404, 'not_found', `no route for GET ${path}`),
    () => errorResponse(403, 'forbidden', 'The Retainer CLI cannot call this route.'),
    () => Response.json({ authoring: { available: false, write: false } }),
  ])('stops before a dependent operation when the feature is absent', async (reply) => {
    const calls: string[] = [];
    const client = new RetainerClient({
      baseUrl: 'http://localhost',
      accessToken: 'cli-token',
      fetch: async (url) => {
        calls.push(new URL(String(url)).pathname);
        return reply();
      },
    });
    await expect(client.prepareAutomation(input)).rejects.toBeInstanceOf(
      RetainerUnsupportedFeatureError,
    );
    expect(calls).toEqual([path]);
  });

  it.each([
    [403, 'forbidden', 'No workspace access.'],
    [404, 'not_found', 'Workspace not found.'],
    [503, 'server_error', 'Unavailable.'],
  ])('preserves probe errors with status %s', async (status, code, message) => {
    const client = new RetainerClient({
      baseUrl: 'http://localhost',
      accessToken: 'cli-token',
      fetch: async () => errorResponse(status, code, message),
    });
    await expect(client.prepareAutomation(input)).rejects.toMatchObject({ status, code, message });
  });

  it('retains network failures and rejects a malformed capability response', async () => {
    const failure = new TypeError('Connection refused');
    const client = new RetainerClient({
      baseUrl: 'http://localhost',
      fetch: async () => {
        throw failure;
      },
    });
    await expect(client.prepareAutomation(input)).rejects.toBe(failure);
    const malformed = new RetainerClient({
      baseUrl: 'http://localhost',
      fetch: async () => Response.json({ authoring: {} }),
    });
    await expect(malformed.prepareAutomation(input)).rejects.toMatchObject({
      code: 'invalid_response',
    });
  });

  it('preserves the CLI-specific route denial outside a CLI client', async () => {
    const message = 'The Retainer CLI cannot call this route.';
    const client = new RetainerClient({
      baseUrl: 'http://localhost',
      fetch: async () => errorResponse(403, 'forbidden', message),
    });
    await expect(client.prepareAutomation(input)).rejects.toMatchObject({
      status: 403,
      code: 'forbidden',
      message,
    });
  });

  it.each([
    [403, 'forbidden', 'Write access is required.'],
    [403, 'forbidden', 'The Retainer CLI cannot call this route.'],
    [404, 'not_found', 'Automation request not found.'],
    [500, 'server_error', 'Internal error.'],
  ])(
    'continues after capability confirmation and preserves operation status %s',
    async (status, code, message) => {
      const calls: string[] = [];
      const client = new RetainerClient({
        baseUrl: 'http://localhost',
        accessToken: 'cli-token',
        fetch: async (url, init) => {
          calls.push(new URL(String(url)).pathname);
          if (calls.length === 1)
            return Response.json({ authoring: { available: true, write: false } });
          expect(init?.method).toBe('POST');
          expect(JSON.parse(String(init?.body))).toEqual(input);
          return errorResponse(status, code, message);
        },
      });
      await expect(client.prepareAutomation(input)).rejects.toBeInstanceOf(RetainerApiError);
      expect(calls).toEqual([path, '/v1/automations/prepare']);
      // A separate request gets the same operation error rather than caching an admission.
      calls.length = 0;
      await expect(client.prepareAutomation(input)).rejects.toMatchObject({
        status,
        code,
        message,
      });
    },
  );
});

describe('REST transport', () => {
  it('preserves the HTTP status of a proxy error without showing its body', async () => {
    const client = new RetainerClient({
      baseUrl: 'http://localhost',
      fetch: async () => new Response('<html>Bad gateway</html>', { status: 502 }),
    });
    await expect(client.queryRecords('person', {})).rejects.toMatchObject({
      status: 502,
      code: 'invalid_response',
      message: 'Retainer returned an unexpected response.',
    });
  });

  it('classifies a response stream interrupted after the headers without repeating the request', async () => {
    let attempts = 0;
    const client = new RetainerClient({
      baseUrl: 'http://localhost',
      fetch: async () => {
        attempts++;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError('Interrupted response'));
            },
          }),
        );
      },
    });
    await expect(client.queryRecords('person', {})).rejects.toBeInstanceOf(RetainerNetworkError);
    expect(attempts).toBe(1);
  });

  it('calls the agent and assignment routes', async () => {
    const requests: string[] = [];
    const client = new RetainerClient({
      baseUrl: 'http://localhost',
      fetch: async (url, init) => {
        const { pathname, search } = new URL(String(url));
        const body = typeof init?.body === 'string' ? ` ${init.body}` : '';
        requests.push(`${init?.method ?? 'GET'} ${pathname}${search}${body}`);
        return Response.json({});
      },
    });
    const definition = { instructions: 'Follow up.', tools: [], channels: {} };
    await client.agents({ limit: 5, objectType: 't1' });
    await client.agent('a 1');
    await client.agentCapabilities();
    await client.agentVersion('a1', 'v1');
    await client.agentTriggerActivity('a1', { limit: 5 });
    await client.createAgent({ name: 'Follow-up', definition });
    await client.saveAgentVersion('a1', { definition });
    await client.restoreAgentVersion('a1', 'v1');
    await client.setAgentState('a1', 'on');
    await client.startAssignment('a1', { goal: 'Ask Dana.', idempotencyKey: 'k-1' });
    await client.messageAgent('a1', { text: 'Ask Dana.', idempotencyKey: 'k-2' });
    await client.agentUpdates({ agent: 'a1' });
    await client.assignments({ agent: 'a1' });
    await client.assignment('j1');
    await client.assignmentRuns('j1');
    await client.assignmentActions('j1');
    await client.messageAssignment('j1', { text: 'News?', idempotencyKey: 'k-3' });
    await client.answerAssignmentQuestion('j1', 'q1', { option: 'Yes' });
    await client.resolveAssignmentAction('j1', 'x1', { outcome: 'done' } as never);
    await client.stopAssignment('j1');
    expect(requests).toEqual([
      'GET /v1/agents?limit=5&objectType=t1',
      'GET /v1/agents/a%201',
      'GET /v1/agents/capabilities',
      'GET /v1/agents/a1/versions/v1',
      'GET /v1/agents/a1/triggers/activity?limit=5',
      `POST /v1/agents ${JSON.stringify({ name: 'Follow-up', definition })}`,
      `POST /v1/agents/a1/versions ${JSON.stringify({ definition })}`,
      'POST /v1/agents/a1/versions/v1/restore {}',
      'POST /v1/agents/a1/state {"state":"on"}',
      'POST /v1/agents/a1/assignments {"goal":"Ask Dana.","idempotencyKey":"k-1"}',
      'POST /v1/agents/a1/messages {"text":"Ask Dana.","idempotencyKey":"k-2"}',
      'GET /v1/agent-updates?agent=a1',
      'GET /v1/assignments?agent=a1',
      'GET /v1/assignments/j1',
      'GET /v1/assignments/j1/runs',
      'GET /v1/assignments/j1/actions',
      'POST /v1/assignments/j1/messages {"text":"News?","idempotencyKey":"k-3"}',
      'POST /v1/assignments/j1/questions/q1/answer {"option":"Yes"}',
      'POST /v1/assignments/j1/actions/x1/resolve {"outcome":"done"}',
      'POST /v1/assignments/j1/stop {}',
    ]);
  });

  it('prepares typed builds and reads their status', async () => {
    const requests: { path: string; method: string; body: unknown }[] = [];
    const client = new RetainerClient({
      baseUrl: 'http://localhost',
      fetch: async (url, init) => {
        requests.push({
          path: new URL(String(url)).pathname,
          method: init?.method ?? 'GET',
          body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
        });
        return Response.json({});
      },
    });
    const build = {
      feature: 'view',
      definition: { object: 'company', kind: 'table', name: 'Review companies' },
    } as const;
    await client.prepareBuild(build);
    await client.buildStatus('build-id');
    expect(requests).toEqual([
      { path: '/v1/builds', method: 'POST', body: build },
      { path: '/v1/builds/build-id/status', method: 'GET', body: null },
    ]);
  });
  it('supports cookie credentials, the CSRF header, and abort propagation', async () => {
    let init: RequestInit | undefined;
    const controller = new AbortController();
    const client = new RetainerClient({
      baseUrl: 'http://localhost',
      credentials: 'include',
      fetch: async (_url, options) => {
        init = options;
        return Response.json({ records: [], nextCursor: null });
      },
    });
    await client.queryRecords('person', {}, controller.signal);
    expect(init?.credentials).toBe('include');
    expect(init?.signal).toBe(controller.signal);
    expect(init?.headers).toMatchObject({ 'X-Retainer-Client': 'web' });
    expect(init?.headers).not.toHaveProperty('authorization');
    expect(init?.headers).not.toHaveProperty('X-Retainer-Workspace');
  });
  it('names the workspace on cookie requests, and not with a key', async () => {
    const seen: RequestInit[] = [];
    const fetch = async (_url: unknown, options?: RequestInit) => {
      if (options) seen.push(options);
      return Response.json({ records: [], nextCursor: null });
    };
    const workspace = '11111111-1111-4111-8111-111111111111';
    await new RetainerClient({ baseUrl: 'http://x', workspace, fetch }).queryRecords('company', {});
    await new RetainerClient({
      baseUrl: 'http://x',
      workspace,
      apiKey: 'rtn_k',
      fetch,
    }).queryRecords('company', {});
    expect(seen[0]?.headers).toMatchObject({ 'X-Retainer-Workspace': workspace });
    expect(seen[1]?.headers).not.toHaveProperty('X-Retainer-Workspace');
  });
  it('preserves typed API errors and bearer clients', async () => {
    let headers: RequestInit['headers'] | undefined;
    const client = new RetainerClient({
      baseUrl: 'http://localhost',
      apiKey: 'rtn_test',
      fetch: async (_url, init) => {
        headers = init?.headers;
        return Response.json(
          { error: { code: 'stale_write', message: 'Changed', details: { updatedAt: 'new' } } },
          { status: 412 },
        );
      },
    });
    await expect(client.patchRecord('id', { values: { name: 'Dana' } })).rejects.toMatchObject({
      status: 412,
      code: 'stale_write',
      details: { updatedAt: 'new' },
    });
    expect(headers).toMatchObject({ authorization: 'Bearer rtn_test' });
  });
  it('returns a failed schema change with its reason, but throws other conflicts', async () => {
    const failed = {
      status: 'failed',
      change: { id: 'c1', error: 'jobTitle has duplicate values' },
      schemaVersion: 3,
      recordIds: ['r1', 'r2'],
    };
    let reply: unknown = failed;
    const client = new RetainerClient({
      baseUrl: 'http://localhost',
      fetch: async () => Response.json(reply, { status: 409 }),
    });
    expect(await client.decideSchemaChange('c1', 'approve')).toEqual(failed);
    expect(await client.proposeSchemaChange([])).toEqual(failed);
    reply = { error: { code: 'already_decided', message: 'this change is already applied' } };
    await expect(client.decideSchemaChange('c1', 'approve')).rejects.toMatchObject({
      status: 409,
      code: 'already_decided',
    });
  });
});

it('builds the retrieval and merge requests', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const client = new RetainerClient({
    baseUrl: 'http://localhost/',
    apiKey: 'rtn_test',
    fetch: async (url, init) => {
      calls.push({ url: url.toString(), init });
      return Response.json({});
    },
  });
  await client.context('r 1', { tokenBudget: 4000 });
  await client.context('r1');
  await client.search({ query: 'renewal', limit: 5 });
  await client.mergeRecords('a', { recordId: 'b' }, 'merge-1');
  await client.dismissMergeSuggestion('s1');
  expect(calls.map((c) => `${c.init?.method ?? 'GET'} ${c.url}`)).toEqual([
    'GET http://localhost/v1/records/r%201/context?tokenBudget=4000',
    'GET http://localhost/v1/records/r1/context',
    'POST http://localhost/v1/search',
    'POST http://localhost/v1/records/a/merge',
    'POST http://localhost/v1/review/merges/s1/dismiss',
  ]);
  expect(JSON.parse(calls[2]?.init?.body as string)).toEqual({ query: 'renewal', limit: 5 });
  expect(calls[3]?.init?.headers).toMatchObject({ 'idempotency-key': 'merge-1' });
});

it('keeps the existing health response contract for database outages', async () => {
  const expected = { status: 'error', version: '0.0.0', database: 'unreachable' };
  const client = new RetainerClient({
    baseUrl: 'http://localhost',
    fetch: async () => Response.json(expected, { status: 503 }),
  });
  expect(await client.health()).toEqual(expected);
});

it('uses scoped member connection routes, staged references and reconnect generation fencing', async () => {
  const seen: { url: string; method: string; body: unknown }[] = [];
  const client = new RetainerClient({
    baseUrl: 'http://retainer.test',
    fetch: async (url, init) => {
      seen.push({
        url: String(url),
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return Response.json({});
    },
  });
  await client.extensionConnections('install/id');
  await client.stageExtensionConnectionSecret('install/id', {
    name: 'apiKey',
    value: 'credential',
  });
  await client.connectExtension('install/id', {
    settings: { days: 31 },
    secretRefs: { apiKey: 'pending' },
  });
  await client.reconnectExtension('install/id', 'member/id', {
    settings: { days: 60 },
    expectedGeneration: 2,
    secretRefs: { apiKey: 'next' },
  });
  await client.disconnectExtension('install/id', 'member/id');
  await client.extensionRuns('install/id', { connection: 'member/id' });
  expect(seen.map((r) => r.method)).toEqual(['GET', 'POST', 'POST', 'POST', 'DELETE', 'GET']);
  expect(seen[0]?.url).toBe('http://retainer.test/v1/extensions/install%2Fid/connections');
  expect(seen[3]?.url).toContain('/connections/member%2Fid/reconnect');
  expect(seen[3]?.body).toMatchObject({ expectedGeneration: 2, secretRefs: { apiKey: 'next' } });
  expect(seen[5]?.url).toContain('connection=member%2Fid');
  expect(seen[2]?.body).not.toHaveProperty('owner');
});

it('reads Home through the versioned API and preserves its filters and abort signal', async () => {
  let seenUrl = '',
    seenInit: RequestInit | undefined;
  const controller = new AbortController();
  const input = { mode: 'records' as const, query: 'Acme', cursor: 'next' };
  const client = new RetainerClient({
    baseUrl: 'http://localhost',
    fetch: async (url, init) => {
      seenUrl = String(url);
      seenInit = init;
      return Response.json({ items: [], references: {}, nextCursor: null });
    },
  });
  await client.workspaceFeed(input, controller.signal);
  expect(seenUrl).toBe('http://localhost/v1/feed/query');
  expect(seenInit?.method).toBe('POST');
  expect(JSON.parse(seenInit?.body as string)).toEqual(input);
  expect(seenInit?.signal).toBe(controller.signal);
});

it('reverts a Home card with the record and exact assertion IDs shown', async () => {
  const input = { recordId: 'record', assertionIds: ['card/id', 'second-assertion'] };
  const client = new RetainerClient({
    baseUrl: 'http://localhost',
    fetch: async (url, init) => {
      expect(String(url)).toBe('http://localhost/v1/feed/card%2Fid/revert');
      expect(init?.method).toBe('POST');
      expect(JSON.parse(init?.body as string)).toEqual(input);
      return Response.json({ id: 'card/id', retractedAssertions: 2 });
    },
  });
  expect(await client.revertFeedUpdate('card/id', input)).toEqual({
    id: 'card/id',
    retractedAssertions: 2,
  });
});

describe('members', () => {
  const setup = () => {
    const paths: string[] = [];
    const client = new RetainerAccountClient({
      baseUrl: 'http://localhost',
      accessToken: 'token',
      workspace: 'sales',
      fetch: async (url) => {
        const { pathname, search } = new URL(String(url));
        paths.push(pathname + search);
        return Response.json({ members: [], assignments: [], items: [], nextCursor: null });
      },
    });
    return { client, paths };
  };

  it('reads who a member field can hold, and keeps account members by workspace ID', async () => {
    const { client, paths } = setup();
    await client.members({ search: 'dana', limit: 5 });
    await client.members({ former: true, object: 'task' });
    await client.members();
    await client.members('w1');
    expect(paths).toEqual([
      '/v1/members?search=dana&limit=5',
      '/v1/members?former=true&object=task',
      '/v1/members',
      '/account/workspaces/w1/members',
    ]);
  });

  it('reads assignments and what is assigned to the person', async () => {
    const { client, paths } = setup();
    await client.memberAssignments('u1');
    await client.assigned();
    expect(paths).toEqual(['/v1/members/u1/assignments', '/v1/assigned']);
  });
});
