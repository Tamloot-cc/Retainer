#!/usr/bin/env node
// Jobs through the real worker, isolated runner, Postgres and API. The Gmail
// and Anthropic transports reach disposable fixtures instead of live accounts.
// Build local packages and development artifacts first, then run
// pnpm test:jobs:compose --build. Omit --build to use the same local images again.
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
import { GMAIL } from '../packages/runner/dist/gmail-contract.js';
import { RetainerClient } from '../packages/sdk/dist/index.js';
import { jobDraftReference } from '../packages/shared/dist/index.js';
import { gmailFixtureAuth, startJobsGmail } from './fixtures/jobs-gmail.mjs';
import { startJobsModel } from './fixtures/jobs-model.mjs';
import { verifyJobsPhase3 } from './fixtures/jobs-phase3.mjs';

const exec = promisify(execFile);
const project = `retainer-jobs-${randomUUID().slice(0, 8)}`;
const postgresPort = await freePort();
const port = await freePort();
const apiPort = await freePort();
const controlPort = await freePort();
const origin = `http://127.0.0.1:${port}`;
const workspaceSlug = 'jobs-fixture';
const providerHost = process.env.RETAINER_JOBS_TEST_HOST ?? 'host.docker.internal';
const artifacts = 'artifacts/extensions';
const appImage = process.env.RETAINER_JOBS_TEST_IMAGE ?? 'retainer:jobs-integration-review';
const runnerImagePrefix = process.env.RETAINER_JOBS_TEST_RUNNERS ?? 'retainer:jobs-fixture';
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

const gmail = await startJobsGmail();
let inspectedSandbox = false;
let danaDraft;
let existingBatch;
const textBlock = (value) => [
  { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) },
];
const toolBlock = (name, input) => [{ type: 'tool_use', id: `toolu_${randomUUID()}`, name, input }];
const danaConfirmation = 'Yes, I confirm that I will attend. DANA_CONFIRMED_FIXTURE.';
const model = await startJobsModel(async (input) => {
  const prompt = JSON.stringify({ system: input.system, messages: input.messages });
  const blocks = input.messages.flatMap(({ content }) =>
    typeof content === 'string' ? [{ type: 'text', text: content }] : content,
  );
  const tools = input.tools ?? [];
  const successfulTool = (name) => {
    const call = blocks.find((block) => block.type === 'tool_use' && block.name === name);
    return (
      call &&
      blocks.find(
        (block) => block.type === 'tool_result' && block.tool_use_id === call.id && !block.is_error,
      )
    );
  };
  if (prompt.includes('JOBS_FIXTURE_AUTHOR_DANA')) {
    if (successfulTool('prepare_job')) return textBlock('Please review the draft for Dana.');
    assert.ok(danaDraft && tools.some(({ name }) => name === 'prepare_job'));
    return toolBlock('prepare_job', danaDraft);
  }
  if (prompt.includes('JOBS_FIXTURE_EXISTING_BATCH')) {
    if (successfulTool('prepare_job_bulk_start'))
      return textBlock('Review the selected tasks before starting.');
    assert.ok(existingBatch && tools.some(({ name }) => name === 'prepare_job_bulk_start'));
    return toolBlock('prepare_job_bulk_start', existingBatch);
  }
  if (prompt.includes('JOBS_FIXTURE_VISIT_DANA')) {
    const message = blocks
      .filter(({ type }) => type === 'text')
      .map(({ text }) => text)
      .join('\n');
    const reply = /"eventId"\s*:\s*"([a-f0-9-]{36})"/.exec(message);
    if (reply) {
      const observed = successfulTool('events_content');
      if (!observed) return toolBlock('events_content', { object: 'email', id: reply[1] });
      assert.match(JSON.stringify(observed.content), /DANA_CONFIRMED_FIXTURE/);
      return textBlock({
        ending: { kind: 'finish', outcome: 'Dana confirmed she will attend.' },
        notesJson: '{}',
        log: 'Read Dana’s confirmation.',
        changed: true,
      });
    }
    if (!successfulTool('gmail_send_email')) {
      assert.ok(tools.some(({ name }) => name === 'gmail_send_email'));
      return toolBlock('gmail_send_email', {
        slot: '0',
        input: {
          to: [{ email: 'dana@example.test' }],
          subject: 'Confirm attendance',
          body: 'Please confirm whether you will attend.',
        },
      });
    }
    return textBlock({
      ending: { kind: 'wait', next: { delayMs: 3_600_000, reason: 'Wait for Dana to confirm.' } },
      notesJson: '{}',
      log: 'Sent the request for confirmation.',
      changed: true,
    });
  }
  assert.match(prompt, /JOBS_FIXTURE_TASK_SUMMARY/);
  if (!inspectedSandbox) {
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
      inspectedSandbox = true;
    }
    assert.ok(inspectedSandbox, 'the disposable project isolated the runner with only its API');
  }
  return textBlock({ summary: 'The task reached Done.' });
});
const temp = mkdtempSync(resolve(tmpdir(), 'retainer-jobs-compose-'));
const override = resolve(temp, 'jobs.yml');
const authSecret = randomBytes(32).toString('hex');
const providerRoute =
  process.platform === 'linux' && providerHost === 'host.docker.internal'
    ? '\n    extra_hosts: ["host.docker.internal:host-gateway"]'
    : '';
const environment = {
  ...process.env,
  RETAINER_PUBLIC_ORIGIN: origin,
  RETAINER_AUTH_SECRET: authSecret,
  RETAINER_JOB_ENDING_SECRET: randomBytes(32).toString('hex'),
  RETAINER_AGENT_RUNTIME_SECRET: randomBytes(32).toString('hex'),
  RETAINER_AGENT_UPSTREAM: 'http://agent:8788',
  RETAINER_MASTRA_PASSWORD: randomBytes(24).toString('hex'),
  ANTHROPIC_API_KEY: 'jobs-automation-fixture',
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
  RETAINER_MODEL_API_KEY: 'jobs-summary-fixture',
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
      RETAINER_JOB_ENDING_SECRET: "\${RETAINER_JOB_ENDING_SECRET}"
      JOBS_FIXTURE_COMPOSIO_ORIGIN: http://${providerHost}:${gmail.port}
      NODE_OPTIONS: --import=/fixtures/jobs-gmail-fetch.mjs
    volumes:
      - ${JSON.stringify(`${resolve('scripts/fixtures/jobs-gmail-fetch.mjs')}:/fixtures/jobs-gmail-fetch.mjs:ro`)}
  control:
    image: ${appImage}
    ports: ["127.0.0.1:${controlPort}:8787"]
    environment:
      DATABASE_URL: postgres://retainer:retainer@postgres:5432/retainer
      RETAINER_ROLE: control
      RETAINER_PUBLIC_ORIGIN: "\${RETAINER_PUBLIC_ORIGIN}"
      RETAINER_AUTH_SECRET: "\${RETAINER_AUTH_SECRET}"
      RETAINER_GOOGLE_CLIENT_ID: jobs-fixture-client
      RETAINER_GOOGLE_CLIENT_SECRET: jobs-fixture-secret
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
    environment:
      RETAINER_JOB_ENDING_SECRET: "\${RETAINER_JOB_ENDING_SECRET}"
  agent:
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
  // session route, user membership and every Jobs input remain live paths.
  const user = randomUUID(),
    organization = randomUUID(),
    workspace = randomUUID();
  const token = randomBytes(32).toString('hex');
  await sql(`insert into users(id,name,email,email_verified) values ('${user}','Jobs Fixture','${gmail.mailbox}',true);
    insert into organizations(id,name) values ('${organization}','Jobs Fixture');
    insert into workspaces(id,organization_id,slug,name) values ('${workspace}','${organization}','${workspaceSlug}','Jobs Fixture');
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
  const { client, sessionToken } = await browserIdentity(user, token);
  let otherAdmin;
  if (process.argv.includes('--phase3')) {
    const admin = randomUUID();
    const adminToken = randomBytes(32).toString('hex');
    await sql(`insert into users(id,name,email,email_verified) values ('${admin}','Schedule Admin','schedule-admin@example.test',true);
      insert into organization_members(organization_id,user_id,role) values ('${organization}','${admin}','member');
      insert into workspace_members(organization_id,workspace_id,user_id,role) values ('${organization}','${workspace}','${admin}','admin');
      insert into sessions(token,user_id,expires_at) values ('${adminToken}','${admin}',now()+interval '1 hour');`);
    otherAdmin = await browserIdentity(admin, adminToken);
  }
  async function sendChat(text) {
    const chat = await client.createAgentChat(undefined, 'web');
    const stream = await client.agentChatToken(chat.id);
    const response = await fetch(new URL(stream.streamUrl, origin), {
      method: 'POST',
      headers: { authorization: `Bearer ${stream.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message: { parts: [{ type: 'text', text }] } }),
      signal: AbortSignal.timeout(90_000),
    });
    const streamText = await response.text();
    assert.ok(response.ok, streamText);
    return chat;
  }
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
  const visible = await until('Jobs and the Gmail send tool', async () => {
    const caps = await client.jobCapabilities();
    const mail = caps.tools.find((tool) => tool.operation === 'gmail_send_email' && tool.account);
    return mail ? { caps, mail } : null;
  });
  const taskType = visible.caps.objects.find((object) => object.name === 'task');
  assert.ok(taskType);
  const status = taskType.fields.find((field) => field.name === 'status');
  const title = taskType.fields.find((field) => field.name === 'title');
  assert.ok(status && title);
  const {
    account,
    label: _label,
    inputSchema: _toolInput,
    outputSchema: _toolOutput,
    ...send
  } = visible.mail;
  const makeMailboxPollDue = () =>
    sql(`update extension_schedules set next_due_at=clock_timestamp()
      where workspace_id='${workspace}' and connection_id='${account.connectionId}'
        and function_id='${GMAIL.poll}'`);
  // The initial poll scans a bounded historical snapshot. Complete it before
  // supplying new mail so the later poll tests provider history consistently.
  await makeMailboxPollDue();
  await until(
    'the mailbox’s initial history scan',
    async () =>
      (
        await sql(`select count(*) from extension_kv where workspace_id='${workspace}'
        and connection_id='${account.connectionId}' and key='gmail-history'
        and value->'scanThrough'='null'::jsonb`)
      ).trim() === '1',
  );
  const plan = await client.createJobPlan('shared');
  const version = await client.createJobPlanVersion(plan.id, {
    name: 'Done-task summaries',
    goal: 'Email me a summary each time a task moves to Done.',
    completionCriteria: 'Gmail accepts the task summary.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    grantCeiling: {
      records: [{ operation: 'records.get', objectTypeId: taskType.id }],
      model: true,
      tools: [send],
      triggerMember: { userId: user, accounts: [account] },
    },
    limits: { maxRuns: 1, maxDays: 1, maxSends: 1 },
    intentSteps: {
      summary: { scope: 'batch', operation: 'model.generate' },
      send: { scope: 'job', operation: 'gmail_send_email' },
    },
    source: `export async function main({ job, deliveries, retainer }: JobContext): Promise<JobReport> {
  const entry = deliveries.find((delivery) => delivery.kind === 'start');
  if (!entry || !job.focusRecordId) throw new Error('no task');
  const task = await retainer.records.get('task', job.focusRecordId);
  if (!task) throw new Error('task unavailable');
  const summary = await retainer.model({ scope: 'batch', step: 'summary', item: entry.id }, {
    instructions: 'JOBS_FIXTURE_TASK_SUMMARY. Summarize the task.', input: { title: task[${JSON.stringify(title.key)}] },
    output: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
  });
  if (summary.status !== 'done') throw new Error('summary unavailable');
  const send = await retainer.tools.call({ scope: 'job', step: 'send', item: entry.id }, 'gmail_send_email', {
    to: [{ email: ${JSON.stringify(gmail.mailbox)} }], subject: 'Task summary', body: summary.result.summary,
  });
  if (send.status !== 'done') return { ending: { kind: 'ask', question: 'Did the summary send?' }, notes: {}, log: 'The send outcome is unresolved.', changed: true };
  return { ending: { kind: 'finish', outcome: 'Summary sent' }, notes: {}, log: 'Gmail accepted the summary.', changed: true };
}`,
  });
  const valid = await until('type-checked task plan', async () => {
    const current = (await client.jobPlan(plan.id)).versions.find(({ id }) => id === version.id);
    assert.notEqual(current?.validation.status, 'invalid', JSON.stringify(current?.validation));
    return current?.validation.status === 'valid' ? current : null;
  });
  await client.consentJobPlanVersion(plan.id, version.id, valid.approvalDigest);
  await client.approveJobPlanVersion(plan.id, version.id, null);
  await client.createJobTrigger(plan.id, {
    expectedVersionId: version.id,
    mode: 'start',
    keyMode: 'occurrence',
    source: {
      kind: 'record_change',
      objectTypeId: taskType.id,
      operation: 'update',
      fieldKey: status.key,
      enteredValue: 'done',
    },
  });

  const task = await client.createRecord('task', {
    values: { title: 'Retainer Jobs acceptance', status: 'todo' },
  });
  // Pause dispatch while the source records both occurrences in their write transactions.
  await compose('stop', 'extension-executor');
  for (const value of ['done', 'todo', 'done'])
    await client.patchRecord(task.id, { values: { status: value } });
  await compose('up', '-d', '--no-build', '--wait', 'extension-executor');
  const done = await until('both task summaries', async () => {
    const { items } = await client.jobs({ planId: plan.id });
    assert.ok(items.length <= 2);
    return items.length === 2 && items.every(({ state }) => state === 'done') ? items : null;
  });
  assert.equal(new Set(done.map(({ id }) => id)).size, 2);
  assert.equal(gmail.sends.length, 2);
  assert.equal(model.requests.length, 2);
  assert.equal(inspectedSandbox, true);
  for (const job of done) {
    assert.equal(job.outcome, 'Summary sent');
    assert.deepEqual(
      (await client.jobActions(job.id)).items.map(({ status }) => status),
      ['done', 'done'],
    );
  }
  console.log(
    'Jobs Phase 1 passed: both task transitions produced one sandbox run and one accepted email each.',
  );

  let oneOffPlanId;
  if (!process.argv.includes('--phase1-only')) {
    assert.equal(visible.caps.agent, true, 'Compose enables the workspace agent for Jobs');
    const dana = await client.createRecord('person', {
      values: { name: { first: 'Dana' }, emails: { primary: 'dana@example.test' } },
    });
    const email = visible.caps.objects.find(({ name, event }) => name === 'email' && event);
    assert.ok(email, 'the Gmail extension exposes its email event type');
    danaDraft = {
      kind: 'one_off',
      focusRecordId: dana.id,
      input: {},
      version: {
        name: 'Dana follow-up',
        goal: 'Follow up with Dana until she confirms',
        completionCriteria: 'Dana confirms she will attend.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        grantCeiling: {
          records: [{ operation: 'records.get', objectTypeId: email.id }],
          model: true,
          tools: [send],
        },
        limits: { maxRuns: 4, maxDays: 2, maxSends: 2 },
        intentSteps: {
          visit: { scope: 'batch', operation: 'agent.turn' },
          invitation: { scope: 'job', operation: 'gmail_send_email' },
        },
        source: `export async function main({ deliveries, retainer }: JobContext): Promise<JobReport> {
  const invitation = deliveries.some((delivery) => delivery.kind === 'start');
  const visit = await retainer.agent({ scope: 'batch', step: 'visit', item: 'dana' }, {
    instructions: 'JOBS_FIXTURE_VISIT_DANA. Ask Dana to confirm by email on Start. Read her reply before deciding whether she has confirmed.',
    slots: invitation ? [{ scope: 'job', step: 'invitation', item: 'first-email' }] : [],
  });
  if (visit.status !== 'done') throw new Error('agent visit unavailable');
  return visit.result;
}`,
      },
    };
    const chat = await sendChat(
      'JOBS_FIXTURE_AUTHOR_DANA. Follow up with Dana until she confirms.',
    );
    const draft = await until('the draft reference from chat', async () => {
      const { messages } = await client.agentChat(chat.id);
      const result = messages
        .flatMap(({ parts }) => parts)
        .find(({ type, output }) => type === 'tool-prepare_job' && output !== undefined);
      return result ? jobDraftReference.parse(result.output) : null;
    });
    oneOffPlanId = draft.planId;
    assert.deepEqual((await client.jobs({ planId: draft.planId })).items, []);
    const review = await until('the checked Dana draft', async () => {
      const current = await client.jobDraftReview(draft.draftId);
      assert.notEqual(current.validation.status, 'invalid', JSON.stringify(current.validation));
      return current.validation.status === 'valid' ? current : null;
    });
    assert.equal(review.version.id, draft.versionId);
    assert.equal(review.version.goal, danaDraft.version.goal);
    assert.ok(review.canStart && review.start);
    const { input, requestId } = review.start;
    const prepared = await client.prepareJob(draft.planId, input);
    assert.equal(prepared.focus.id, dana.id);
    assert.deepEqual(
      prepared.accounts.map(({ provider }) => provider),
      ['gmail'],
    );
    const start = { ...input, approvalProof: prepared.approvalProof };
    const receipt = await client.startJob(draft.planId, start, requestId);
    assert.deepEqual(await client.startJob(draft.planId, start, requestId), receipt);

    const waiting = await until('Dana’s invitation and a parked job', async () => {
      const job = await client.job(receipt.jobId);
      assert.ok(!['stuck', 'expired', 'done'].includes(job.state), JSON.stringify(job));
      return job.state === 'waiting' && job.sendCount === 1 ? job : null;
    });
    assert.ok(waiting.timer && Date.parse(waiting.timer.at) > Date.now());
    assert.equal(gmail.sends.length, 3);
    const invitation = gmail.sends.at(-1);
    assert.match(invitation.raw, /dana@example\.test/);
    gmail.receiveReply(invitation.threadId, danaConfirmation);
    // Advance only the fixture mailbox's poll schedule. Ingestion, delivery,
    // agent read and settlement still go through the product workers.
    await makeMailboxPollDue();
    const confirmed = await until('the job finished from Dana’s imported reply', async () => {
      const job = await client.job(receipt.jobId);
      assert.ok(!['stuck', 'expired'].includes(job.state), JSON.stringify(job));
      return job.state === 'done' ? job : null;
    });
    assert.equal(confirmed.outcome, 'Dana confirmed she will attend.');
    assert.equal(confirmed.timer, null);
    assert.equal(gmail.sends.length, 3);
    assert.deepEqual(
      (await client.jobActions(receipt.jobId)).items
        .map(({ operation, status }) => `${operation}:${status}`)
        .sort(),
      ['agent.turn:done', 'agent.turn:done', 'gmail_send_email:done'],
    );
    assert.equal(
      (await client.jobRuns(receipt.jobId)).items.filter(({ state }) => state === 'settled').length,
      2,
    );
    console.log(
      'Jobs Phase 2 passed: chat staged the draft review, one send parked the job, and Dana’s imported reply finished it.',
    );
  }
  await until('both fixed-step model calls in usage and traces', async () => {
    const usage = (
      await sql(`select count(*) from ai_usage where workspace_id='${workspace}' and kind='job'`)
    ).trim();
    const traces = (
      await sql(
        `select count(*) from model_calls where workspace_id='${workspace}' and owner_kind='job' and outcome='completed'`,
      )
    ).trim();
    return usage === '2' && traces === '2';
  });
  if (process.argv.includes('--phase3')) {
    await verifyJobsPhase3({
      origin,
      workspaceSlug,
      sessionToken,
      memberId: user,
      client,
      otherAdmin,
      oneOffPlanId,
      taskPlan: plan,
      taskType,
      task: task.record,
      model,
      gmail,
      until,
      stageInChat: async (input) => {
        existingBatch = input;
        const chat = await sendChat(
          'JOBS_FIXTURE_EXISTING_BATCH. Use the approved action on the selected tasks.',
        );
        return until('the batch review in chat', async () => {
          const { messages } = await client.agentChat(chat.id);
          const part = messages
            .flatMap(({ parts }) => parts)
            .find(({ type, output }) => type === 'tool-prepare_job_bulk_start' && output?.reviewId);
          return part ? { chatId: chat.id, path: part.output.path } : null;
        });
      },
    });
  }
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
