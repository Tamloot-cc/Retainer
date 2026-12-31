#!/usr/bin/env node
// Agents through the real worker, isolated runner, Postgres and API. The Gmail
// and Anthropic transports reach disposable fixtures instead of live accounts.
// Build local packages and development artifacts first, then run
// pnpm test:agents:compose --build. Omit --build to use the same local images again.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHmac, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { RetainerClient } from '../packages/sdk/dist/index.js';
import { gmailFixtureAuth, startAgentsGmail } from './fixtures/agents-gmail.mjs';
import { startAgentsModel } from './fixtures/agents-model.mjs';

const exec = promisify(execFile);
const project = `retainer-agents-${randomUUID().slice(0, 8)}`;
const postgresPort = await freePort();
const port = await freePort();
const apiPort = await freePort();
const controlPort = await freePort();
const origin = `http://127.0.0.1:${port}`;
const workspaceSlug = 'agents-fixture';
const providerHost = process.env.RETAINER_AGENTS_TEST_HOST ?? 'host.docker.internal';
const artifacts = 'artifacts/extensions';
const appImage = process.env.RETAINER_AGENTS_TEST_IMAGE ?? 'retainer:agents-integration-review';
const runnerImagePrefix = process.env.RETAINER_AGENTS_TEST_RUNNERS ?? 'retainer:agents-fixture';
const buildImages = process.argv.includes('--build');

async function freePort() {
  const socket = createServer();
  await new Promise((done) => socket.listen(0, '127.0.0.1', done));
  const { port } = socket.address();
  await new Promise((done) => socket.close(done));
  return port;
}

function json(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

const command = async (args, env) =>
  (await exec('docker', args, { env, maxBuffer: 4 * 1024 * 1024 })).stdout;
const productCommit = (await exec('git', ['rev-parse', 'HEAD'])).stdout.trim();
async function build(args) {
  const archive = spawn('git', ['archive', '--format=tar', productCommit], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const docker = spawn('docker', ['build', ...args, '-'], {
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  const completed = (child) =>
    new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`${child.spawnfile} exited with code ${code}`));
      });
    });
  docker.stdin.on('error', (error) => {
    if (error.code !== 'EPIPE') archive.kill();
  });
  archive.stdout.pipe(docker.stdin);
  await Promise.all([completed(archive), completed(docker)]);
}
if (buildImages) {
  await build([
    '-f',
    'docker/Dockerfile',
    '--build-arg',
    `PRODUCT_COMMIT=${productCommit}`,
    '-t',
    appImage,
  ]);
}
const bundles = [];
const executables = [];
for (const bundleId of ['job-runner', 'gmail']) {
  const metadata = json(`${artifacts}/${bundleId}/metadata.json`);
  const tag = `${runnerImagePrefix}-${bundleId}`;
  if (buildImages) {
    assert.equal(metadata.commit, productCommit, `rebuild the ${bundleId} fixture artifact first`);
    await build([
      '-f',
      'docker/Dockerfile.extension-runner',
      '-t',
      tag,
      '--build-arg',
      `BUNDLE_ID=${bundleId}`,
      '--build-arg',
      `RELEASE_DIGEST=${metadata.releaseDigest}`,
    ]);
  }
  const [image] = JSON.parse(await command(['image', 'inspect', tag]));
  assert.equal(image.Config.Labels['retainer.extension.release'], metadata.releaseDigest);
  bundles.push({
    id: bundleId,
    image: image.Id,
    releaseDigest: metadata.releaseDigest,
    functionIds: metadata.functionIds,
    verifierFunctionIds: [],
  });
  executables.push(...json(`${artifacts}/${bundleId}/executables.json`));
}
const catalog = json(`${artifacts}/gmail/catalog.json`);
const [gmailRelease] = catalog;
const dockerSocket = (
  await command(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'])
).trim();
assert.ok(dockerSocket.startsWith('unix://'));
const keys = generateKeyPairSync('ed25519');

const gmail = await startAgentsGmail();
let checkedSandbox = false;
let requested = false;
let finished = false;
const model = await startAgentsModel(async (input) => {
  const tool = (name, args) => {
    assert.ok(
      input.tools?.some((entry) => entry.name === name),
      'Expected tool ' + name,
    );
    return [{ type: 'tool_use', id: 'toolu_' + randomUUID(), name, input: args }];
  };
  const prompt = JSON.stringify(input.messages);
  if (prompt.includes('COMPOSE_CODE_ONLY')) {
    if (!checkedSandbox) {
      const runner = bundles.find(({ id }) => id === 'job-runner');
      const ids = (
        await command(['ps', '--filter', `ancestor=${runner.image}`, '--format', '{{.ID}}'])
      )
        .trim()
        .split(/\s+/);
      assert.ok(ids[0], 'the model call came from a running job sandbox');
      for (const id of ids) {
        const [container] = JSON.parse(await command(['inspect', id]));
        if (container.Config.Labels['retainer.extension.launcher'] !== `${project}-run`) continue;
        const networks = Object.values(container.NetworkSettings.Networks);
        assert.equal(networks.length, 1);
        assert.equal(container.HostConfig.ReadonlyRootfs, true);
        assert.equal(container.HostConfig.Privileged, false);
        assert.ok(!container.Config.Env.some((value) => /^HTTPS?_PROXY=/.test(value)));
        const [network] = JSON.parse(await command(['network', 'inspect', networks[0].NetworkID]));
        assert.equal(network.Internal, true);
        assert.deepEqual(
          Object.values(network.Containers)
            .map(({ Name }) => Name)
            .sort(),
          [container.Name.slice(1), `${project}-api`].sort(),
        );
        checkedSandbox = true;
      }
      assert.ok(checkedSandbox, 'the disposable project isolated the runner with only its API');
    }

    return [{ type: 'text', text: JSON.stringify({ kind: 'fixture_result' }) }];
  }
  if (!requested) {
    requested = true;
    return tool('classify', {});
  }
  assert.ok(prompt.includes('fixture_result'), 'The sandbox result must reach the next turn');
  finished = true;
  return tool('finish', { outcome: 'Verified' });
});

const temp = mkdtempSync(resolve(tmpdir(), 'retainer-agents-compose-'));
const override = resolve(temp, 'jobs.yml');
const authSecret = randomBytes(32).toString('hex');
const providerRoute =
  process.platform === 'linux' && providerHost === 'host.docker.internal'
    ? '\n    extra_hosts: ["host.docker.internal:host-gateway"]'
    : '';
const environment = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  RETAINER_AGENTS_CODE_MODEL: 'claude-sonnet-4-6',
  RETAINER_AGENTS_CODE_MODEL_CALLS_PER_DAY: '10',
  RETAINER_PUBLIC_ORIGIN: origin,
  RETAINER_AUTH_SECRET: authSecret,
  RETAINER_AGENT_RUNTIME_SECRET: randomBytes(32).toString('hex'),
  RETAINER_AGENT_UPSTREAM: 'http://agent:8788',
  RETAINER_MASTRA_PASSWORD: randomBytes(24).toString('hex'),
  ANTHROPIC_API_KEY: 'agents-automation-fixture',
  RETAINER_LAUNCHER_TOKEN: randomBytes(32).toString('hex'),
  RETAINER_EXTENSION_ISSUER: origin,
  RETAINER_EXTENSION_RUN_PUBLIC_KEY: JSON.stringify(keys.publicKey.export({ format: 'jwk' })),
  RETAINER_EXTENSION_RUN_PRIVATE_KEY: JSON.stringify(keys.privateKey.export({ format: 'jwk' })),
  RETAINER_EXTENSION_CATALOG: JSON.stringify(catalog),
  RETAINER_EXTENSION_EXECUTABLES: JSON.stringify(executables),
  RETAINER_EXTENSION_BUNDLES: JSON.stringify(bundles),
  // On a Mac the daemon runs in a VM, so containers mount the socket at the VM's path.
  RETAINER_DOCKER_SOCKET:
    process.platform === 'darwin' ? '/var/run/docker.sock' : dockerSocket.slice('unix://'.length),
  RETAINER_EXECUTION_API_CONTAINER: `${project}-api`,
  RETAINER_EXECUTION_PROXY_CONTAINER: `${project}-egress`,
  RETAINER_EXECUTION_NETWORK_PREFIX: `${project}-run`,
  RETAINER_MODEL_API_KEY: 'agents-summary-fixture',
  RETAINER_MODEL_UPSTREAM_ORIGIN: `http://${providerHost}:${model.port}`,
  COMPOSIO_API_KEY: gmailFixtureAuth.apiKey,
  RETAINER_GMAIL_COMPOSIO_AUTH_CONFIG_ID: gmailFixtureAuth.authConfigId,
};

writeFileSync(
  override,
  `services:
  postgres:
    ports: !override ["127.0.0.1:${postgresPort}:5432"]
  retainer:
    image: ${appImage}${providerRoute}
    ports: !override ["127.0.0.1:${apiPort}:8787"]
    environment:
      RETAINER_AUTH_SECRET: "\${RETAINER_AUTH_SECRET}"
      AGENTS_FIXTURE_COMPOSIO_ORIGIN: http://${providerHost}:${gmail.port}
      NODE_OPTIONS: --import=/fixtures/agents-gmail-fetch.mjs
    volumes:
      - ${JSON.stringify(`${resolve('scripts/fixtures/agents-gmail-fetch.mjs')}:/fixtures/agents-gmail-fetch.mjs:ro`)}
  control:
    image: ${appImage}
    ports: ["127.0.0.1:${controlPort}:8787"]
    environment:
      DATABASE_URL: postgres://retainer:retainer@postgres:5432/retainer
      RETAINER_ROLE: control
      RETAINER_PUBLIC_ORIGIN: "\${RETAINER_PUBLIC_ORIGIN}"
      RETAINER_AUTH_SECRET: "\${RETAINER_AUTH_SECRET}"
      RETAINER_GOOGLE_CLIENT_ID: agents-fixture-client
      RETAINER_GOOGLE_CLIENT_SECRET: agents-fixture-secret
    depends_on:
      retainer:
        condition: service_healthy
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8787/account/providers').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
      interval: 5s
      timeout: 3s
      retries: 30
  extension-egress:
    image: ${appImage}
  extension-launcher:
    image: ${appImage}
  extension-executor:
    image: ${appImage}
    image: ${appImage}${providerRoute}
    environment:
      ANTHROPIC_BASE_URL: http://${providerHost}:${model.port}/v1
`,
  { mode: 0o600 },
);

const composeFiles = ['compose.yml', 'compose.extensions.yml', 'compose.agent.yml'];
const compose = (...args) =>
  command(
    [
      'compose',
      '-p',
      project,
      ...composeFiles.flatMap((file) => ['-f', resolve('docker', file)]),
      '-f',
      override,
      ...args,
    ],
    environment,
  );
const sql = (statement) =>
  compose(
    'exec',
    '-T',
    'postgres',
    'psql',
    '-U',
    'retainer',
    '-v',
    'ON_ERROR_STOP=1',
    '-Atc',
    statement,
  );

async function until(label, check) {
  const deadline = Date.now() + 90_000;
  for (;;) {
    const value = await check();
    if (value) return value;
    assert.ok(Date.now() < deadline, `timed out waiting for ${label}`);
    await delay(250);
  }
}

// One browser origin for the split API and accounts roles, while the dedicated
// executor keeps its existing direct path to the API on the Compose network.
const front = createHttpServer((incoming, outgoing) => {
  const { pathname, search } = new URL(incoming.url, origin);
  const account = pathname === '/account' || pathname.startsWith('/account/');
  const metadata = pathname.startsWith('/.well-known/oauth-authorization-server');
  const upstream = httpRequest(
    {
      hostname: '127.0.0.1',
      port: account || metadata ? controlPort : apiPort,
      path: pathname + search,
      method: incoming.method,
      headers: incoming.headers,
    },
    (response) => {
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    },
  );
  upstream.once('error', () => {
    if (outgoing.headersSent) outgoing.destroy();
    else outgoing.writeHead(502).end('Fixture service unavailable');
  });
  outgoing.once('close', () => upstream.destroy());
  incoming.pipe(upstream);
});

try {
  await new Promise((done, reject) => {
    front.once('error', reject);
    front.listen(port, '127.0.0.1', done);
  });
  await compose('up', '-d', '--no-build', '--wait', '--wait-timeout', '180');

  // Seed only authentication for this disposable database. The application's
  // session route, user membership and every Agents input remain live paths.
  const user = randomUUID(),
    organization = randomUUID(),
    workspace = randomUUID();
  const token = randomBytes(32).toString('hex');
  await sql(`insert into users(id,name,email,email_verified) values ('${user}','Agents Fixture','${gmail.mailbox}',true);
    insert into organizations(id,name) values ('${organization}','Agents Fixture');
    insert into workspaces(id,organization_id,slug,name) values ('${workspace}','${organization}','${workspaceSlug}','Agents Fixture');
    insert into organization_members(organization_id,user_id,role) values ('${organization}','${user}','owner');
    insert into workspace_members(organization_id,workspace_id,user_id,role) values ('${organization}','${workspace}','${user}','admin');
    insert into sessions(token,user_id,expires_at) values ('${token}','${user}',now()+interval '1 hour');`);
  async function browserIdentity(memberId, token) {
    const signature = createHmac('sha256', authSecret).update(token).digest('base64');
    const sessionToken = encodeURIComponent(`${token}.${signature}`);
    function sessionFetch(url, init) {
      const headers = new Headers(init?.headers);
      headers.set('cookie', `retainer.session_token=${sessionToken}`);
      return fetch(url, { ...init, headers });
    }
    const me = await sessionFetch(`${origin}/account`);
    assert.equal(me.status, 200, 'the signed-in accounts bootstrap');
    const account = await me.json();
    assert.equal(account.user.id, memberId);
    assert.ok(
      account.organizations.some(({ workspaces }) =>
        workspaces.some(
          ({ id, slug, role }) => id === workspace && slug === workspaceSlug && role === 'admin',
        ),
      ),
    );
    const client = new RetainerClient({
      baseUrl: origin,
      workspace,
      fetch: sessionFetch,
    });
    return { client, sessionToken };
  }
  const { client } = await browserIdentity(user, token);
  const initial = await client.applyTemplate('starter');
  if (initial.status === 'proposed') await client.decideSchemaChange(initial.change.id, 'approve');

  const installationInput = {
    registrationId: gmailRelease.manifest.universalId,
    version: gmailRelease.manifest.version,
    settings: { historyDays: 2 },
  };
  const preview = await client.previewExtension(installationInput);
  const installation = await client.installExtension(
    { ...installationInput, planDigest: preview.planDigest },
    randomUUID(),
  );
  await until('Gmail installation activation', async () => {
    const current = await client.extension(installation.id);
    assert.notEqual(current.state, 'error', JSON.stringify(current.lastError));
    return current.state === 'active';
  });
  const attempt = await client.authorizeGmail(installation.id, 2, true);
  await client.finishGmailAuthorization(installation.id, attempt.attemptId);
  assert.ok(gmail.mailbox.endsWith('@example.test'));
  const created = await client.createAgent({
    name: 'Mailbox check',
    definition: {
      instructions: 'Use classify, then finish.',
      tools: [],
      channels: {},
      limits: { days: 1, runs: 3, sends: 0, modelUsd: 1 },
      code: `export const tools = {
        classify: tool({
          description: 'Read the scripted answer.',
          input: { type: 'object', properties: {}, additionalProperties: false },
          async run(input, ctx) {
            return await ctx.model('local', {
              instructions: 'COMPOSE_CODE_ONLY',
              input: {},
              output: {type: 'object', properties: { kind: { type: 'string' } }, required: ['kind']},
            });
          },
        }),
      };`,
    },
  });
  await until('sandbox code check', async () => {
    const item = await client.agent(created.id);
    if (item.pendingVersion) assert.equal(item.pendingVersion.check, 'checking');
    return !item.pendingVersion && item.versionId;
  });
  await client.setAgentState(created.id, 'on');
  const { assignment } = await client.startAssignment(created.id, {
    goal: 'Verify the isolated runtime.',
    idempotencyKey: randomUUID(),
  });
  await until('the assignment finishes', async () => {
    const work = await client.assignment(assignment.id);
    assert.ok(!model.problems.length, JSON.stringify(model.problems));
    return work.state === 'done';
  });
  assert.ok(checkedSandbox && requested && finished);
  assert.equal(gmail.sends.length, 0);
} catch (error) {
  console.error(error);
  for (const problem of model.problems) console.error('Model fixture refused a request:', problem);
  console.error(
    (
      await compose(
        'logs',
        '--tail',
        '12',
        'retainer',
        'extension-executor',
        'extension-launcher',
        'agent',
        'control',
      ).catch(() => '')
    ).trim(),
  );
  throw error;
} finally {
  await compose('down', '-v', '--remove-orphans').catch(() => {});
  front.closeAllConnections();
  front.close();
  await Promise.all([gmail.close(), model.close()]);
  rmSync(temp, { recursive: true, force: true });
}
