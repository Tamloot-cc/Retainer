import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JOB_RUNNER_FUNCTION_ID } from '@retainer/shared';
import { expect, it } from 'vitest';
import { DockerSandbox } from './docker.js';

it('permits a remote HTTPS API through the trusted proxy without attaching a local API container', () => {
  const options = {
    socketPath: '/unused',
    networkPrefix: 'reviewed-execution',
    apiContainer: '',
    apiOrigin: 'https://api.example',
    proxyContainer: 'trusted-proxy',
    proxyOrigin: 'http://proxy:3128',
    bundles: [],
  };
  expect(() => new DockerSandbox(options)).not.toThrow();
  expect(() => new DockerSandbox({ ...options, apiOrigin: 'http://api.example' })).toThrow(
    'requires HTTPS',
  );
  expect(() => new DockerSandbox({ ...options, proxyContainer: '' })).toThrow(
    'fixed API and proxy',
  );
  expect(
    () =>
      new DockerSandbox({ ...options, apiContainer: 'trusted-api', apiOrigin: 'http://api:8787' }),
  ).not.toThrow();
});

it.each([['job', JOB_RUNNER_FUNCTION_ID]])(
  'requires a local API when registering the closed %s runner',
  (runner, functionId) => {
    const options = {
      socketPath: '/unused',
      networkPrefix: 'reviewed-execution',
      apiContainer: '',
      apiOrigin: 'https://api.example',
      proxyContainer: 'trusted-proxy',
      proxyOrigin: 'http://proxy:3128',
      bundles: [
        {
          id: `${runner}-runner`,
          image: `sha256:${'c'.repeat(64)}`,
          releaseDigest: 'a'.repeat(64),
          functionIds: [functionId],
          verifierFunctionIds: [],
        },
      ],
    };
    expect(() => new DockerSandbox(options)).toThrow(
      `${runner} runner requires a local API container`,
    );
    expect(
      () =>
        new DockerSandbox({
          ...options,
          apiContainer: 'trusted-api',
          apiOrigin: 'http://api:8787',
        }),
    ).not.toThrow();
  },
);

it('refuses old Docker engines before declaring isolated execution healthy', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'retainer-engine-'));
  const socketPath = join(directory, 'docker.sock');
  let version = '27.5.1';
  const engine = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1.47/version') res.end(JSON.stringify({ Version: version }));
    else if (req.url === '/v1.47/containers/trusted-proxy/json')
      res.end(JSON.stringify({ State: { Running: true } }));
    else {
      res.writeHead(404);
      res.end('{}');
    }
  });
  await new Promise<void>((resolve) => engine.listen(socketPath, resolve));
  try {
    const sandbox = new DockerSandbox({
      socketPath,
      networkPrefix: 'engine-proof',
      apiContainer: '',
      apiOrigin: 'https://api.example',
      proxyContainer: 'trusted-proxy',
      proxyOrigin: 'http://proxy:3128',
      bundles: [],
    });
    await expect(sandbox.health()).rejects.toThrow('Docker 28 or later');
    version = '28.0.4';
    expect(await sandbox.health()).toEqual({
      status: 'ok',
      protocolVersion: 1,
      runtimeVersion: 'node24',
      bundles: 0,
    });
    version = 'invalid';
    await expect(sandbox.health()).rejects.toThrow('Docker 28 or later');
  } finally {
    engine.closeAllConnections();
    await new Promise<void>((resolve) => engine.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

it('gives verifiers their own slots and reuses a passing health check', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'retainer-engine-'));
  const socketPath = join(directory, 'docker.sock');
  let version = '27.5.1',
    versionChecks = 0;
  const held: (() => void)[] = [];
  const engine = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1.47/version') {
      versionChecks++;
      res.end(JSON.stringify({ Version: version }));
    } else if (req.url === '/v1.47/containers/trusted-proxy/json')
      res.end(JSON.stringify({ State: { Running: true } }));
    else if (req.url?.startsWith('/v1.47/images/'))
      res.end(
        JSON.stringify({
          Config: {
            Labels: {
              'retainer.extension.protocol': '1',
              'retainer.extension.runtime': 'node24',
              'retainer.extension.release': 'a'.repeat(64),
              'retainer.extension.bundle': 'proof',
            },
          },
        }),
      );
    else if (req.url === '/v1.47/networks/create')
      // Runs stall here, holding their slots, until the test releases them.
      held.push(() => {
        res.writeHead(500);
        res.end('{}');
      });
    else {
      res.writeHead(500);
      res.end('{}');
    }
  });
  await new Promise<void>((resolve) => engine.listen(socketPath, resolve));
  const runId = '0d6c3c43-4a3f-4f0c-8f0b-3c1b6f9f4a11',
    verifierId = '6b0f1d9e-2a57-4c6f-9f60-0f6f3f8f9a22';
  const sandbox = new DockerSandbox({
    socketPath,
    networkPrefix: 'capacity-proof',
    apiContainer: '',
    apiOrigin: 'https://api.example',
    proxyContainer: 'trusted-proxy',
    proxyOrigin: 'http://proxy:3128',
    bundles: [
      {
        id: 'proof',
        image: `sha256:${'c'.repeat(64)}`,
        releaseDigest: 'a'.repeat(64),
        functionIds: [runId],
        verifierFunctionIds: [verifierId],
      },
    ],
    capacity: { run: 2, verify: 1 },
  });
  const run = () =>
    sandbox.run(
      'proof',
      {
        protocolVersion: 1,
        runId: '7e4b0c55-8a2d-4c1e-9b3f-6d5e4c3b2a10',
        attempt: 1,
        installationId: '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4a5b',
        releaseDigest: 'a'.repeat(64),
        functionId: runId,
        input: {},
        apiOrigin: 'https://api.example',
        runToken: 'rt_run_proof',
        deadline: new Date(Date.now() + 60000).toISOString(),
      },
      new AbortController().signal,
    );
  const verify = () =>
    sandbox.verify(
      'proof',
      {
        protocolVersion: 1,
        kind: 'webhook',
        verificationId: '2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d',
        releaseDigest: 'a'.repeat(64),
        functionId: verifierId,
        rawBody: '',
        headers: {},
        secret: 'proof',
        deadline: new Date(Date.now() + 4000).toISOString(),
      },
      new AbortController().signal,
    );
  try {
    // A failed check is never reused: the next launch checks again.
    await expect(verify()).rejects.toThrow('Docker 28 or later');
    version = '28.0.4';
    await expect(verify()).rejects.toThrow('Docker operation failed');
    expect(versionChecks).toBe(2);
    const runs = [run(), run()];
    for (let i = 0; i < 100 && held.length < 2; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(held).toHaveLength(2);
    // Runs are at capacity, yet a verifier still launches, reusing the passing check.
    await expect(run()).rejects.toThrow('launcher capacity unavailable');
    await expect(verify()).rejects.toThrow('Docker operation failed');
    expect(versionChecks).toBe(2);
    for (const release of held) release();
    await Promise.allSettled(runs);
  } finally {
    engine.closeAllConnections();
    await new Promise<void>((resolve) => engine.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

it('joins only the proxy to a run’s network and passes each credential only to its bundle', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'retainer-engine-'));
  const socketPath = join(directory, 'docker.sock');
  const releaseDigest = 'a'.repeat(64);
  const network = 'b'.repeat(64);
  const functionId = '0d6c3c43-4a3f-4f0c-8f0b-3c1b6f9f4a11';
  const bundles = ['enrichment', 'treg', 'resend-inbox', 'fixture'].map((id, index) => ({
    id,
    image: `sha256:${String(index).repeat(64)}`,
    releaseDigest,
    functionIds: [functionId],
  }));
  const environments: string[][] = [];
  const connected: string[] = [];
  const engine = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1.47/version') {
      res.end(JSON.stringify({ Version: '28.0.4' }));
    } else if (
      ['trusted-api', 'trusted-proxy'].some((name) => req.url === `/v1.47/containers/${name}/json`)
    ) {
      res.end(JSON.stringify({ State: { Running: true } }));
    } else if (req.url?.startsWith('/v1.47/images/')) {
      const bundle = bundles.find((b) => req.url?.includes(encodeURIComponent(b.image)));
      res.end(
        JSON.stringify({
          Config: {
            Labels: {
              'retainer.extension.protocol': '1',
              'retainer.extension.runtime': 'node24',
              'retainer.extension.release': releaseDigest,
              'retainer.extension.bundle': bundle?.id,
            },
          },
        }),
      );
    } else if (req.url === '/v1.47/networks/create') {
      res.end(JSON.stringify({ Id: network }));
    } else if (req.url === `/v1.47/networks/${network}/connect`) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      connected.push(JSON.parse(Buffer.concat(chunks).toString()).Container);
      res.end('{}');
    } else if (req.method === 'GET' && req.url === `/v1.47/networks/${network}`) {
      res.end(
        JSON.stringify({
          Internal: true,
          EnableIPv6: false,
          Options: { 'com.docker.network.bridge.gateway_mode_ipv4': 'isolated' },
        }),
      );
    } else {
      if (req.url?.startsWith('/v1.47/containers/create?')) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        environments.push(JSON.parse(Buffer.concat(chunks).toString()).Env);
      }
      // Stop at container creation so only the launch configuration is tested.
      res.writeHead(500);
      res.end('{}');
    }
  });
  await new Promise<void>((resolve) => engine.listen(socketPath, resolve));
  try {
    const sandbox = new DockerSandbox({
      socketPath,
      networkPrefix: 'credential-proof',
      apiContainer: 'trusted-api',
      apiOrigin: 'https://api.example',
      proxyContainer: 'trusted-proxy',
      proxyOrigin: 'http://proxy:3128',
      credentials: {
        EXA_API_KEY: 'fixture-deployment-key',
        TREG_TOKEN: 'fixture-treg-token',
        RESEND_INBOX_API_KEY: 'fixture-resend-key',
      },
      bundles,
    });
    for (const { id } of bundles) {
      await expect(
        sandbox.run(
          id,
          {
            protocolVersion: 1,
            runId: '7e4b0c55-8a2d-4c1e-9b3f-6d5e4c3b2a10',
            attempt: 1,
            installationId: '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4a5b',
            releaseDigest,
            functionId,
            input: {},
            apiOrigin: 'https://api.example',
            runToken: 'rt_run_proof',
            deadline: new Date(Date.now() + 60000).toISOString(),
          },
          new AbortController().signal,
        ),
      ).rejects.toThrow('Docker operation failed');
    }
    // Run networks come and go; the proxy must never reach the API through one.
    expect(connected).toEqual(bundles.map(() => 'trusted-proxy'));
    expect(
      environments.map((env) =>
        env.filter((value) => /^(EXA_API_KEY|TREG_TOKEN|RESEND_INBOX_API_KEY)=/.test(value)),
      ),
    ).toEqual([
      ['EXA_API_KEY=fixture-deployment-key'],
      ['TREG_TOKEN=fixture-treg-token'],
      ['RESEND_INBOX_API_KEY=fixture-resend-key'],
      [],
    ]);
  } finally {
    engine.closeAllConnections();
    await new Promise<void>((resolve) => engine.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
