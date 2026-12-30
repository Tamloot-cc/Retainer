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
const require = createRequire(new URL('../packages/voice/package.json', import.meta.url));
const { WebSocket } = require('ws');
const twilio = require('twilio');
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
// Agents take calls only where Twilio reaches the API over https.
const publicOrigin = 'https://retainer.example.test';
const voiceOrigin = `http://127.0.0.1:${voicePort}`;
const env = {
  ...process.env,
  RETAINER_PUBLIC_ORIGIN: publicOrigin,
  RETAINER_JOB_ENDING_SECRET: randomBytes(32).toString('hex'),
  RETAINER_AGENT_RUNTIME_SECRET: randomBytes(32).toString('hex'),
  RETAINER_MASTRA_PASSWORD: randomBytes(16).toString('hex'),
  RETAINER_VOICE_RUNTIME_SECRET: randomBytes(32).toString('hex'),
  RETAINER_VOICE_PUBLIC_ORIGIN: 'https://voice.example.test',
  RETAINER_TWILIO_ACCOUNT_SID: `AC${'a'.repeat(32)}`,
  RETAINER_TWILIO_AUTH_TOKEN: randomBytes(32).toString('hex'),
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
    environment:
      RETAINER_AGENTS: "true"
      RETAINER_JOB_ENDING_SECRET: \${RETAINER_JOB_ENDING_SECRET}
    volumes:
      - ${JSON.stringify(`${path('voice-agent-compose-api.mjs')}:/app/customer-smoke.mjs:ro`)}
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
  throw new Error('Voice agent Compose check timed out');
}

try {
  await compose('up', '-d', '--no-build', '--wait', '--wait-timeout', '180');
  await until(async () => (await fetch(`${origin}/health`)).ok);
  await until(async () => (await fetch(`${voiceOrigin}/health`)).ok);
  const { key, voice, text, number, agentNumber } = JSON.parse(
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
    let goodbye = false;
    let audioChunks = 0;
    ws.on('error', reject);
    ws.on('open', () =>
      ws.send(JSON.stringify({ type: 'start', id: voice.id, admission: voice.admission })),
    );
    ws.on('message', (raw, binary) => {
      if (binary) {
        if (++audioChunks === 1) ws.send(Buffer.alloc(960));
        return;
      }
      const { type, name } = JSON.parse(raw.toString());
      if (type === 'mark') {
        if (audioChunks >= 2 && /^goodbye-\d+$/.test(name)) goodbye = true;
        ws.send(JSON.stringify({ mark: name }));
      }
    });
    ws.on('close', () => {
      clearTimeout(timer);
      if (goodbye) done();
      else reject(new Error('The browser stream closed before goodbye playback'));
    });
  });
  const request = `const r = await fetch('http://127.0.0.1:8788/customers/${text.id}/run', {
    method:'POST', headers: {authorization:'Bearer '+process.env.RETAINER_AGENT_RUNTIME_SECRET,'content-type':'application/json'},
    body:JSON.stringify(${JSON.stringify({ admission: text.admission, text: 'Are you open?' })})});
    console.log(r.status); if (!r.ok) process.exit(1);`;
  const status = await compose('exec', '-T', 'agent', 'node', '--input-type=module', '-e', request);
  assert.equal(status.trim(), '200');
  const accountSid = env.RETAINER_TWILIO_ACCOUNT_SID;
  const signature = (url, form) =>
    twilio.getExpectedTwilioSignature(env.RETAINER_TWILIO_AUTH_TOKEN, url, form);
  /** Twilio reports a call to one of the hooks, which answers with the stream to open. */
  async function ring(path, to, callSid) {
    const form = {
      AccountSid: accountSid,
      CallSid: callSid,
      Direction: 'inbound',
      From: '+12025550123',
      To: to,
    };
    const inbound = await fetch(`${origin}${path}`, {
      method: 'POST',
      headers: { 'x-twilio-signature': signature(`${publicOrigin}${path}`, form) },
      body: new URLSearchParams(form),
    });
    assert.equal(inbound.status, 200);
    const twiml = await inbound.text();
    assert.match(twiml, /<Connect><Stream url="wss:\/\/voice\.example\.test\/twilio">/);
    const id = twiml.match(/name="id" value="([^"]+)"/)?.[1];
    const admission = twiml.match(/name="admission" value="([^"]+)"/)?.[1];
    assert(id && admission);
    return { id, admission, callSid };
  }
  const mediaUrl = new URL('/twilio', voiceOrigin);
  mediaUrl.protocol = 'ws:';
  /** The caller's side of the stream. With `hangUp` they end it once their request was answered. */
  const talk = ({ id, admission, callSid }, streamSid, hangUp) =>
    new Promise((done, reject) => {
      const ws = new WebSocket(mediaUrl, {
        handshakeTimeout: 5000,
        headers: { 'x-twilio-signature': signature('wss://voice.example.test/twilio', {}) },
      });
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error('Phone stream did not close'));
      }, 10_000);
      let over = false;
      let audioChunks = 0;
      const send = (event, fields) => ws.send(JSON.stringify({ event, streamSid, ...fields }));
      ws.on('error', reject);
      ws.on('open', () =>
        send('start', {
          start: {
            callSid,
            streamSid,
            accountSid,
            mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 },
            customParameters: { id, admission, callSid },
          },
        }),
      );
      ws.on('message', (raw) => {
        const { event, mark } = JSON.parse(raw.toString());
        if (event === 'media' && ++audioChunks === 1) {
          send('media', {
            media: { track: 'inbound', payload: Buffer.alloc(160, 0xff).toString('base64') },
          });
        }
        if (event === 'media' && audioChunks === 2 && hangUp) {
          over = true;
          send('stop', { stop: { accountSid, callSid } });
        }
        if (event === 'mark') {
          if (audioChunks >= 2 && /^goodbye-\d+$/.test(mark.name)) over = true;
          send('mark', { mark });
        }
      });
      ws.on('close', () => {
        clearTimeout(timer);
        if (over) done();
        else reject(new Error('The phone stream closed before it was over'));
      });
    });
  const { id: callId, ...call } = await ring(
    '/voice-agents/hooks/twilio/call',
    number,
    `CA${'c'.repeat(32)}`,
  );
  await talk({ id: callId, ...call }, `MZ${'d'.repeat(32)}`);

  // An agent answers a call the same way, and its voice uses a tool (agents-rebuild-step-3 §6).
  async function api(path, body) {
    const response = await fetch(`${origin}/v1${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }),
    });
    assert(response.ok, `${path}: ${await response.clone().text()}`);
    return response.json();
  }
  const line = (await api('/agents/capabilities')).numbers.find(
    (candidate) => candidate.number === agentNumber,
  );
  assert(line);
  const agent = await api('/agents', {
    name: 'Front desk',
    definition: {
      instructions: 'Finish what callers asked for.',
      tools: ['upsert_record'],
      channels: {
        phone: {
          numberId: line.id,
          instructions: 'Take messages.',
          greeting: 'Welcome to the front desk.',
          language: 'en',
          tools: ['upsert_record'],
        },
      },
      triggers: [{ name: 'calls', on: { kind: 'phone' }, do: { start: { goal: 'Help them.' } } }],
      limits: { days: 1, runs: 5, sends: 5, modelUsd: 1 },
    },
  });
  await api(`/agents/${agent.id}/state`, { state: 'on' });
  const agentCall = await ring('/agents/hooks/twilio/call', agentNumber, `CA${'e'.repeat(32)}`);
  await talk(agentCall, `MZ${'f'.repeat(32)}`, true);
  const [assignment] = (await api(`/agents/${agent.id}/assignments`)).items;
  assert(assignment);
  const ended = await until(async () => {
    const { items } = await api(`/assignments/${assignment.id}/runs`);
    return items.find(({ call }) => call?.id === agentCall.id && call.outcome)?.call;
  });
  assert.equal(ended.outcome, 'answered');
  const { items: did } = await api(`/assignments/${assignment.id}/actions`);
  assert.equal(did.find(({ tool }) => tool === 'upsert_record')?.status, 'done');

  const events = await until(async () => {
    const response = await fetch(`${origin}/v1/events/query`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ filter: { channel: 'voice_agent' } }),
    });
    const page = await response.json();
    return page.records?.length === 4 ? page.records : undefined;
  });
  assert.deepEqual(
    events.map(({ event }) => event.externalId).sort(),
    [text.id, voice.id, callId, agentCall.id].sort(),
  );
  console.log('Voice agent phone, browser and text, and an agent’s call: Compose test passed.');
} finally {
  await compose('down', '-v', '--remove-orphans').catch(() => {});
  rmSync(temporary, { recursive: true, force: true });
}
