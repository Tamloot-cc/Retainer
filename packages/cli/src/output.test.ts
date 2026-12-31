import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';

const run = promisify(execFile);
const bin = fileURLToPath(new URL('../dist/index.js', import.meta.url));
let config: string;
beforeAll(async () => {
  config = await mkdtemp(join(tmpdir(), 'retainer-cli-test-'));
});
afterAll(async () => {
  if (config) await rm(config, { recursive: true, force: true });
});

async function command(...args: string[]) {
  const { stdout, stderr, code } = await run(process.execPath, [bin, ...args], {
    env: { ...process.env, XDG_CONFIG_HOME: config },
    timeout: 3000,
  }).then(
    (result) => ({ ...result, code: 0 }),
    (error: { code: number; stderr: string; stdout: string }) => error,
  );
  expect(stderr).toBe('');
  expect(stdout.trim().split('\n')).toHaveLength(1);
  return { code, data: JSON.parse(stdout) };
}

async function saveFixtureLogin(origin: string, workspace: string) {
  const directory = join(config, 'retainer');
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, 'credentials.json'),
    JSON.stringify({
      servers: {
        [origin]: {
          accessToken: 'fixture-token',
          refreshToken: 'unused',
          accessExpiresAt: Date.now() + 600_000,
          workspace,
        },
      },
    }),
  );
}

it('produces one complete machine-readable help document in a buffered shell', async () => {
  const result = await command('--help');
  expect(result).toMatchObject({
    code: 0,
    data: {
      commands: expect.arrayContaining([
        expect.objectContaining({ command: 'invite', example: expect.stringContaining('--org') }),
        expect.objectContaining({ command: 'jobs', args: expect.stringContaining('--plan') }),
        expect.objectContaining({
          command: 'job bulk-prepare',
          target: expect.stringContaining('browser review link'),
        }),
        expect.objectContaining({
          command: 'job-plan approve',
          target: expect.stringContaining('web app'),
        }),
        expect.objectContaining({ command: 'job-plan preview-status' }),
        expect.objectContaining({
          command: 'workspace delete',
          target: expect.stringContaining('click'),
        }),
      ]),
    },
  });
  const names = result.data.commands.map(({ command }: { command: string }) => command);
  expect(names).toEqual(expect.arrayContaining(['job-plan prepare', 'extension enable']));
  expect(result.data.usage).toContain('--remote --reason');
});

it('reports wrong usage and a missing login without a prompt', async () => {
  await expect(command('nonsense')).resolves.toMatchObject({
    code: 2,
    data: {
      error: 'invalid_usage',
      next: 'retainer --help',
    },
  });
  await expect(command('whoami', '--server', 'http://127.0.0.1:9')).resolves.toMatchObject({
    code: 3,
    data: {
      error: 'not_logged_in',
      next: expect.stringContaining('retainer login'),
    },
  });
});

it('requires the reason for remote builds and rejects the retired execution flag', async () => {
  await expect(command('build', 'prepare', '--remote', '--file', '-')).resolves.toMatchObject({
    code: 2,
    data: { error: 'invalid_usage', message: expect.stringContaining('--reason') },
  });
  await expect(
    command('build', 'prepare', '--remote', '--file', '-', '--execute'),
  ).resolves.toMatchObject({
    code: 2,
    data: { error: 'invalid_usage', message: expect.stringContaining('--execute') },
  });
});

it('asks for a new login after one refusal from the account route', async () => {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    response.writeHead(401, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { code: 'unauthorized', message: 'Login ended.' } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing test address');
    const origin = `http://127.0.0.1:${address.port}`;
    await saveFixtureLogin(origin, 'sales');
    await expect(command('whoami', '--server', origin)).resolves.toMatchObject({
      code: 3,
      data: { error: 'not_logged_in', message: 'Login ended.' },
    });
    expect(requests).toBe(1);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it('explains key mode and returns a nonzero exit code', async () => {
  const server = createServer((_request, response) => response.writeHead(404).end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing test address');
    await expect(
      command('login', '--server', `http://127.0.0.1:${address.port}`),
    ).resolves.toMatchObject({
      code: 1,
      data: { error: 'key_mode', next: 'retainer-ops --help' },
    });
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it.each([
  [['job', 'note', 'job', '--message', 'Ready'], '--idempotency-key'],
  [['job-plan', 'held', 'plan'], '--file'],
  [['jobs', '--state', 'unknown-state'], 'Choose a job state'],
  [['agent', 'create'], '--file'],
  [['agent', 'start', 'agent', '--file', 'work.json'], '--idempotency-key'],
  [['agent', 'message', 'agent', '--idempotency-key', 'a'], '--message'],
  [['agent', 'restore', 'agent'], 'Check the arguments for retainer agent restore'],
  [['assignment', 'answer', 'assignment', 'question'], '--option <option> or --message'],
  [
    ['assignment', 'answer', 'assignment', 'question', '--option', 'Yes', '--message', 'Yes'],
    '--option <option> or --message',
  ],
  [
    ['assignment', 'resolve', 'assignment', 'action', '--outcome', 'sent'],
    'done, not_done or dropped',
  ],
] as const)('validates usage before login for %j', async (args, message) => {
  await expect(command(...args)).resolves.toMatchObject({
    code: 2,
    data: { message: expect.stringContaining(message) },
  });
});

it('passes Jobs filters and stages review without using an execution route', async () => {
  const workspace = { id: 'workspace-id', slug: 'sales', name: 'Sales', role: 'admin' };
  const received: {
    url?: string | undefined;
    method?: string | undefined;
    key?: string | string[] | undefined;
    body?: unknown;
  }[] = [];
  const server = createServer(async (request, response) => {
    const body = await text(request);
    received.push({
      url: request.url,
      method: request.method,
      key: request.headers['idempotency-key'],
      body: body ? JSON.parse(body) : undefined,
    });
    const data =
      request.url === '/account'
        ? { organizations: [{ workspaces: [workspace] }] }
        : request.method === 'POST'
          ? {
              reviewId: 'review-1',
              planId: 'plan-id',
              versionId: 'version-1',
              path: '/app/w/sales/jobs/plans/plan-id?bulkReview=review-1',
            }
          : { items: [], nextCursor: null };
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(data));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing test address');
    const origin = `http://127.0.0.1:${address.port}`;
    await saveFixtureLogin(origin, workspace.slug);
    const reviewed = {
      expectedVersionId: 'version-1',
      recordIds: ['record-1', 'record-2'],
      input: { day: 'Tuesday' },
    };
    const reviewedFile = join(config, 'reviewed.json');
    await writeFile(reviewedFile, JSON.stringify(reviewed));

    await expect(
      command(
        'jobs',
        '--server',
        origin,
        '--plan',
        'plan-id',
        '--record',
        'record-1',
        '--state',
        'waiting',
        '--failing',
      ),
    ).resolves.toMatchObject({ code: 0, data: { workspace, result: { items: [] } } });
    await expect(
      command('job', 'bulk-prepare', 'plan-id', '--server', origin, '--file', reviewedFile),
    ).resolves.toMatchObject({
      code: 6,
      data: { url: `${origin}/app/w/sales/jobs/plans/plan-id?bulkReview=review-1` },
    });
    await expect(
      command('job-plan', 'approve', 'plan-id', 'version-1', '--server', origin),
    ).resolves.toMatchObject({
      code: 6,
      data: { url: `${origin}/app/w/sales/jobs/plans/plan-id?version=version-1` },
    });
    const calls = received.filter(({ url }) => url !== '/account');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.method).toBe('GET');
    expect(Object.fromEntries(new URL(calls[0]?.url ?? '', origin).searchParams)).toEqual({
      planId: 'plan-id',
      focusRecordId: 'record-1',
      state: 'waiting',
      failing: 'true',
    });
    expect(calls[1]).toMatchObject({
      url: '/v1/job-plans/plan-id/jobs/bulk-reviews',
      method: 'POST',
      body: reviewed,
    });
    expect(calls[1]?.key).toBeUndefined();
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it.each([
  {
    status: 404,
    error: { code: 'not_found', message: 'no route for GET /v1/automations/capabilities' },
  },
  {
    status: 403,
    error: { code: 'forbidden', message: 'The Retainer CLI cannot call this route.' },
  },
])(
  'reports unsupported automation authoring before submitting a request (status $status)',
  async ({ status, error }) => {
    const workspace = { id: 'workspace-id', slug: 'sales', name: 'Sales', role: 'admin' };
    const calls: (string | undefined)[] = [];
    const server = createServer((request, response) => {
      calls.push(request.url);
      response.setHeader('content-type', 'application/json');
      if (request.url === '/account') {
        response.end(JSON.stringify({ organizations: [{ workspaces: [workspace] }] }));
        return;
      }
      response.writeHead(status).end(JSON.stringify({ error }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing test address');
      const origin = `http://127.0.0.1:${address.port}`;
      await saveFixtureLogin(origin, workspace.slug);
      const input = join(config, 'automation.json');
      await writeFile(
        input,
        JSON.stringify({
          intent: 'cancel',
          requestId: '11111111-1111-4111-8111-111111111111',
          expectedRevision: '22222222-2222-4222-8222-222222222222',
          idempotencyKey: 'cancel-fixture',
        }),
      );
      await expect(
        command('automation', 'prepare', '--server', origin, '--file', input),
      ).resolves.toMatchObject({
        code: 1,
        data: {
          error: 'unsupported_feature',
          feature: 'automation authoring',
          message: expect.stringContaining('Upgrade the server'),
        },
      });
      expect(calls).toEqual(['/account', '/v1/automations/capabilities']);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  },
);

it('paginates review items without requiring Jobs routes', async () => {
  const workspace = { id: 'workspace-id', slug: 'sales', name: 'Sales', role: 'admin' };
  const pairs: (string | null)[][] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    response.setHeader('content-type', 'application/json');
    if (url.pathname === '/account') {
      response.end(JSON.stringify({ organizations: [{ workspaces: [workspace] }] }));
      return;
    }
    if (url.pathname.startsWith('/v1/jobs/') || url.pathname.startsWith('/v1/job-plans/')) {
      response.writeHead(403).end(
        JSON.stringify({
          error: { code: 'forbidden', message: 'The Retainer CLI cannot call this route.' },
        }),
      );
      return;
    }
    if (url.pathname === '/v1/schema/changes') {
      response.end(JSON.stringify({ changes: [], nextCursor: null }));
      return;
    }
    if (url.pathname === '/v1/extensions') {
      response.end(JSON.stringify({ installations: [] }));
      return;
    }
    if (url.pathname !== '/v1/review') {
      response.writeHead(404).end('{}');
      return;
    }
    const merge = url.searchParams.get('mergeSuggestionsCursor');
    const question = url.searchParams.get('jobQuestionsCursor');
    pairs.push([merge, question]);
    if (pairs.length > 4) {
      response.writeHead(500).end('{}');
      return;
    }
    const nextQuestion = question === 'q3' ? null : `q${pairs.length}`;
    response.end(
      JSON.stringify({
        mergeSuggestions: [],
        jobQuestions: [],
        nextCursors: { mergeSuggestions: merge ? null : 'm1', jobQuestions: nextQuestion },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing test address');
    const origin = `http://127.0.0.1:${address.port}`;
    await saveFixtureLogin(origin, workspace.slug);
    await expect(
      command('review', 'show', '00000000-0000-4000-8000-000000000001', '--server', origin),
    ).resolves.toMatchObject({
      code: 2,
      data: { message: 'That review item was not found. Run retainer review.' },
    });
    expect(pairs).toEqual([
      [null, null],
      ['m1', 'q1'],
      [null, 'q2'],
      [null, 'q3'],
    ]);
    pairs.length = 0;
    await expect(command('review', '--server', origin)).resolves.toMatchObject({
      code: 0,
      data: {
        workspaces: [{ automationsUrl: `${origin}/app/w/sales/automations?filter=attention` }],
      },
    });
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it('reads, prepares and checks Job drafts with browser links from the built CLI', async () => {
  const workspace = { id: 'workspace-id', slug: 'sales', name: 'Sales', role: 'admin' };
  const reviewPath = '/app/w/sales/jobs/drafts/draft-1';
  const draft = {
    planId: 'plan-1',
    versionId: 'version-2',
    draftId: 'draft-1',
    validation: { status: 'pending' },
    reviewPath,
  };
  const definition = { goal: 'Review CRM handoffs' };
  const payload = {
    kind: 'shared',
    target: { planId: 'plan-1', expectedActiveVersionId: 'version-1' },
    version: definition,
  };
  const calls: unknown[] = [];
  const server = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json');
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/account') {
      response.end(JSON.stringify({ organizations: [{ workspaces: [workspace] }] }));
      return;
    }
    calls.push({
      path: `${url.pathname}${url.search}`,
      method: request.method,
      key: request.headers['idempotency-key'] ?? null,
      body: request.method === 'POST' ? JSON.parse(await text(request)) : null,
    });
    if (url.pathname === '/v1/job-plans/plan-1/authoring')
      response.end(
        JSON.stringify({
          planId: 'plan-1',
          activeVersionId: 'version-1',
          versionId: 'version-2',
          definition,
        }),
      );
    else if (url.pathname === '/v1/job-drafts') response.writeHead(202).end(JSON.stringify(draft));
    else if (url.pathname === '/v1/job-drafts/draft-1')
      response.end(JSON.stringify({ ...draft, state: 'pending' }));
    else response.writeHead(404).end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing test address');
    const origin = `http://127.0.0.1:${address.port}`;
    await saveFixtureLogin(origin, workspace.slug);
    const file = join(config, 'job-authoring-input.json');
    await writeFile(file, JSON.stringify(payload));
    await expect(
      command('job-plan', 'show', 'plan-1', '--for-edit', '--draft', 'draft-1', '--server', origin),
    ).resolves.toMatchObject({
      code: 0,
      data: { result: { activeVersionId: 'version-1', definition } },
    });
    await expect(
      command(
        'job-plan',
        'prepare',
        '--file',
        file,
        '--idempotency-key',
        'retry-1',
        '--server',
        origin,
      ),
    ).resolves.toEqual({ code: 0, data: { ...draft, reviewUrl: `${origin}${reviewPath}` } });
    await expect(
      command('job-plan', 'draft-status', 'draft-1', '--server', origin),
    ).resolves.toEqual({
      code: 0,
      data: { ...draft, state: 'pending', reviewUrl: `${origin}${reviewPath}` },
    });
    expect(calls).toEqual([
      {
        path: '/v1/job-plans/plan-1/authoring?draftId=draft-1',
        method: 'GET',
        key: null,
        body: null,
      },
      { path: '/v1/job-drafts', method: 'POST', key: 'retry-1', body: payload },
      { path: '/v1/job-drafts/draft-1', method: 'GET', key: null, body: null },
    ]);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it('keeps a filed deletion request when its link cannot be emailed', async () => {
  const workspace = { id: 'workspace-id', slug: 'sales', name: 'Sales', role: 'admin' };
  const reviewPath = '/app/deletion-requests/workspace-id/request-1';
  const filed: unknown[] = [];
  const server = createServer(async (request, response) => {
    const body = await text(request);
    response.setHeader('content-type', 'application/json');
    if (request.url === '/account')
      response.end(JSON.stringify({ organizations: [{ workspaces: [workspace] }] }));
    else if (request.url === '/v1/deletion-requests') {
      filed.push(JSON.parse(body));
      response.writeHead(201).end(JSON.stringify({ id: 'request-1', reviewPath }));
    } else
      response
        .writeHead(503)
        .end(JSON.stringify({ error: { code: 'email_not_configured', message: 'No email.' } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing test address');
    const origin = `http://127.0.0.1:${address.port}`;
    await saveFixtureLogin(origin, workspace.slug);
    const remove = (...args: string[]) =>
      command('record', 'delete', 'record-1', 'record-2', ...args, '--server', origin);
    await expect(remove()).resolves.toMatchObject({ code: 2 });
    expect(filed).toEqual([]);
    const url = `${origin}${reviewPath}`;
    const direct = await remove('--reason', 'Test data');
    expect(direct).toMatchObject({ code: 6, data: { id: 'request-1', url } });
    expect(filed).toEqual([{ recordIds: ['record-1', 'record-2'], reason: 'Test data' }]);
    await expect(remove('--reason', 'Test data', '--remote')).resolves.toMatchObject({
      code: 6,
      data: { id: 'request-1', url, warning: expect.stringContaining('No email.') },
    });
    expect(filed).toHaveLength(2);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it.each([
  [['members', 'search', 'dana'], '/v1/members?search=dana'],
  [['members', 'former', '--cursor', '100'], '/v1/members?former=true&cursor=100'],
  [['assigned'], '/v1/assigned'],
  [
    ['whatsapp', 'chats', '--query', 'dana', '--unmatched', '--number', '+12025550137'],
    '/v1/whatsapp-chats?search=dana&unmatched=true&number=%2B12025550137',
  ],
  [['whatsapp', 'chat', 'c1', '--cursor', 'older'], '/v1/whatsapp-chats/c1?cursor=older'],
  [['whatsapp', 'page'], '/v1/whatsapp-chats/page'],
  [['whatsapp', 'page', 'on'], '/v1/whatsapp-chats/page'],
])('reads %j from the workspace', async (args, expected) => {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url ?? '');
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        organizations: [{ workspaces: [{ id: 'w1', slug: 'sales' }] }],
        members: [],
        items: [],
        nextCursor: null,
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing test address');
    const origin = `http://127.0.0.1:${address.port}`;
    await saveFixtureLogin(origin, 'sales');
    await expect(command(...args, '--server', origin)).resolves.toMatchObject({ code: 0 });
    expect(paths).toContain(expected);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it.each([
  [['page', 'publish', 'page'], '--revision'],
  [['page', 'use-version', 'page'], 'arguments'],
  [['page', 'pull'], 'arguments'],
  [['page', 'answer', 'a1', '--delete', '--restore'], '--delete or --restore'],
  // Another command's option is refused, never ignored.
  [['page', 'publish', 'page', '--revision', '1', '--force'], '--force'],
  [['page', 'links', 'page', '--deleted'], '--deleted'],
  [['page', 'answers', '--record', 'a', '--record', 'b'], '--record'],
  [['whatsapp', 'chat', 'c1', '--query', 'refund'], '--query'],
  [['whatsapp', 'chats', '--channel', 'x'], '--channel'],
] as const)('validates usage before login for %j', async (args, message) => {
  await expect(command(...args)).resolves.toMatchObject({
    code: 2,
    data: { error: 'invalid_usage', message: expect.stringContaining(message) },
  });
});

/** Runs commands against a server that has agents, or one that has them off. */
async function agentServer(off: boolean) {
  const workspace = { id: 'workspace-id', slug: 'sales', name: 'Sales', role: 'admin' };
  const calls: { request: string; body?: unknown }[] = [];
  const server = createServer(async (request, response) => {
    const body = await text(request);
    response.setHeader('content-type', 'application/json');
    if (request.url === '/account') {
      response.end(JSON.stringify({ organizations: [{ workspaces: [workspace] }] }));
      return;
    }
    const called = `${request.method} ${request.url}`;
    calls.push({ request: called, ...(body && { body: JSON.parse(body) }) });
    if (off)
      response
        .writeHead(404)
        .end(JSON.stringify({ error: { code: 'not_found', message: `no route for ${called}` } }));
    else response.end(JSON.stringify({ id: 'answer' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test address');
  const origin = `http://127.0.0.1:${address.port}`;
  await saveFixtureLogin(origin, workspace.slug);
  return {
    calls,
    use: (...args: string[]) => command(...args, '--server', origin),
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

it('sends each agent command to its route', async () => {
  const server = await agentServer(false);
  try {
    const file = join(config, 'agent.json');
    await writeFile(file, JSON.stringify({ goal: 'Ask Dana.' }));
    const key = ['--idempotency-key', 'key-1'];
    const said = { text: 'Hello', idempotencyKey: 'key-1' };
    const [agent, about] = [randomUUID(), randomUUID()];
    const commands: [args: string[], request: string, body?: unknown][] = [
      [['agents'], 'GET /v1/agents'],
      [['agent', 'show', 'a'], 'GET /v1/agents/a'],
      [['agent', 'create', '--file', file], 'POST /v1/agents', { goal: 'Ask Dana.' }],
      [['agent', 'save', 'a', '--file', file], 'POST /v1/agents/a/versions', { goal: 'Ask Dana.' }],
      [['agent', 'restore', 'a', 'v'], 'POST /v1/agents/a/versions/v/restore'],
      [['agent', 'on', 'a'], 'POST /v1/agents/a/state', { state: 'on' }],
      [['agent', 'pause', 'a'], 'POST /v1/agents/a/state', { state: 'paused' }],
      [['agent', 'archive', 'a'], 'POST /v1/agents/a/state', { state: 'archived' }],
      [
        ['agent', 'start', 'a', '--file', file, ...key],
        'POST /v1/agents/a/assignments',
        { goal: 'Ask Dana.', idempotencyKey: 'key-1' },
      ],
      [['agent', 'message', 'a', '--message', 'Hello', ...key], 'POST /v1/agents/a/messages', said],
      [
        ['agent', 'test', 'a', '--file', file, ...key],
        'POST /v1/agents/a/test',
        { goal: 'Ask Dana.', idempotencyKey: 'key-1' },
      ],
      [['agent', 'versions', 'a'], 'GET /v1/agents/a/versions'],
      [
        ['agent', 'conversations', 'a', '--channel', 'email'],
        'GET /v1/agents/a/conversations?channel=email',
      ],
      [['agent', 'conversation', 'a', 'k'], 'GET /v1/agents/a/conversations/k'],
      [['agent', 'updates'], 'GET /v1/agent-updates'],
      [['agent', 'updates', agent], `GET /v1/agent-updates?agent=${agent}`],
      [['assignments', agent], `GET /v1/assignments?agent=${agent}`],
      [
        ['assignments', agent, '--about', about, '--state', 'live'],
        `GET /v1/assignments?agent=${agent}&about=${about}&state=live`,
      ],
      [['assignments', '--attention', 'mine'], 'GET /v1/assignments?attention=mine'],
      [['assignment', 'show', 's'], 'GET /v1/assignments/s'],
      [['assignment', 'runs', 's'], 'GET /v1/assignments/s/runs'],
      [['assignment', 'actions', 's'], 'GET /v1/assignments/s/actions'],
      [
        ['assignment', 'message', 's', '--message', 'Hello', ...key],
        'POST /v1/assignments/s/messages',
        said,
      ],
      [
        ['assignment', 'answer', 's', 'q', '--option', 'Yes'],
        'POST /v1/assignments/s/questions/q/answer',
        { option: 'Yes' },
      ],
      [
        ['assignment', 'resolve', 's', 'x', '--outcome', 'done', '--message', 'In Sent'],
        'POST /v1/assignments/s/actions/x/resolve',
        { outcome: 'done', note: 'In Sent' },
      ],
      [['assignment', 'stop', 's'], 'POST /v1/assignments/s/stop'],
    ];
    for (const [args, request, body] of commands) {
      const answer = await server.use(...args);
      expect(answer, args.join(' ')).toMatchObject({ code: 0, data: { result: { id: 'answer' } } });
      const call = server.calls.at(-1);
      expect(call?.request, args.join(' ')).toBe(request);
      if (body) expect(call?.body, args.join(' ')).toEqual(body);
    }
  } finally {
    await server.close();
  }
}, 30_000);

it('says when the server has agents off', async () => {
  const server = await agentServer(true);
  try {
    await expect(server.use('agents')).resolves.toMatchObject({
      code: 1,
      data: {
        error: 'unsupported_feature',
        feature: 'agents',
        message: expect.stringContaining('RETAINER_AGENTS=true'),
      },
    });
  } finally {
    await server.close();
  }
});
