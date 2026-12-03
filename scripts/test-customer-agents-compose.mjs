import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const { WebSocket } = createRequire(new URL('../packages/voice/package.json', import.meta.url))(
  'ws',
);
async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  await new Promise((resolve) => server.close(resolve));
  return address.port;
}

const root = process.cwd();
const project = `retainer-customer-${randomUUID().slice(0, 8)}`;
const temporary = mkdtempSync(resolve(tmpdir(), 'retainer-customer-compose-'));
const port = await freePort();
const pgPort = await freePort();
const voicePort = await freePort();
const origin = `http://127.0.0.1:${port}`;
const voiceOrigin = `http://127.0.0.1:${voicePort}`;
const env = {
  ...process.env,
  RETAINER_PUBLIC_ORIGIN: origin,
  RETAINER_AGENT_RUNTIME_SECRET: randomBytes(32).toString('hex'),
  RETAINER_MASTRA_PASSWORD: randomBytes(16).toString('hex'),
  RETAINER_VOICE_RUNTIME_SECRET: randomBytes(32).toString('hex'),
  RETAINER_VOICE_PUBLIC_ORIGIN: voiceOrigin,
  RETAINER_VOICE_ALLOWED_ORIGINS: origin,
  RETAINER_VOICE_MODEL: 'openai/fixture',
  OPENAI_API_KEY: 'unused-compose-fixture',
  ANTHROPIC_API_KEY: 'unused-compose-fixture',
};
const override = resolve(temporary, 'override.yml');
const path = (name) => resolve(root, 'scripts/fixtures', name);
writeFileSync(
  override,
  `services:
  postgres:
    ports: !override ["127.0.0.1:${pgPort}:5432"]
  retainer:
    image: retainer:agent-review
    ports: !override ["127.0.0.1:${port}:8787"]
    volumes:
      - ${JSON.stringify(`${path('customer-agent-compose-api.mjs')}:/app/customer-smoke.mjs:ro`)}
  agent:
    image: retainer:agent-review
    environment:
      ANTHROPIC_BASE_URL: http://voice:8790
    networks:
      default: {}
      voice-api: {}
  voice:
    image: retainer:voice-review
    command: ["node", "customer-smoke.mjs"]
    ports: !override ["127.0.0.1:${voicePort}:8789"]
    volumes:
      - ${JSON.stringify(`${path('customer-voice-compose.mjs')}:/app/customer-smoke.mjs:ro`)}
`,
  { mode: 0o600 },
);

const files = [
  'docker/compose.yml',
  'docker/compose.agent.yml',
  'docker/compose.voice.yml',
  override,
];
const compose = async (...args) =>
  (
    await exec(
      'docker',
      ['compose', '-p', project, ...files.flatMap((file) => ['-f', file]), ...args],
      {
        cwd: root,
        env,
        maxBuffer: 4 * 1024 * 1024,
      },
    )
  ).stdout;

async function until(read) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await read().catch(() => undefined);
    if (result) return result;
    await delay(250);
  }
  throw new Error('Customer agent Compose check timed out');
}

try {
  await compose('up', '-d', '--no-build', '--wait', '--wait-timeout', '180');
  await until(async () => (await fetch(`${origin}/health`)).ok);
  await until(async () => (await fetch(`${voiceOrigin}/health`)).ok);
  const { key, voice, text } = JSON.parse(
    (await compose('exec', '-T', 'retainer', 'node', 'customer-smoke.mjs'))
      .trim()
      .split('\n')
      .at(-1),
  );
  const voiceUrl = new URL('/browser', voiceOrigin);
  voiceUrl.protocol = 'ws:';
  await new Promise((done, reject) => {
    const ws = new WebSocket(voiceUrl, { origin, handshakeTimeout: 5000 });
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('Voice did not close'));
    }, 10_000);
    ws.on('error', reject);
    ws.on('open', () =>
      ws.send(JSON.stringify({ type: 'start', id: voice.id, admission: voice.admission })),
    );
    ws.on('message', (raw, binary) => {
      if (binary) {
        ws.send(Buffer.alloc(960));
        return;
      }
      const { type, name } = JSON.parse(raw.toString());
      if (type === 'mark') ws.send(JSON.stringify({ mark: name }));
    });
    ws.on('close', () => {
      clearTimeout(timer);
      done();
    });
  });
  const request = `const r = await fetch('http://127.0.0.1:8788/customers/${text.id}/run', {
    method:'POST', headers: {authorization:'Bearer '+process.env.RETAINER_AGENT_RUNTIME_SECRET,'content-type':'application/json'},
    body:JSON.stringify(${JSON.stringify({ admission: text.admission, text: 'Are you open?' })})});
    console.log(r.status); if (!r.ok) process.exit(1);`;
  const status = await compose('exec', '-T', 'agent', 'node', '--input-type=module', '-e', request);
  assert.equal(status.trim(), '200');
  const events = await until(async () => {
    const response = await fetch(`${origin}/v1/events/query`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ filter: { channel: 'customer_agent' } }),
    });
    const page = await response.json();
    return page.records?.length === 2 ? page.records : undefined;
  });
  assert.deepEqual(events.map(({ event }) => event.externalId).sort(), [text.id, voice.id].sort());
  console.log('Customer voice and text Compose test passed.');
} finally {
  await compose('down', '-v', '--remove-orphans').catch(() => {});
  rmSync(temporary, { recursive: true, force: true });
}
