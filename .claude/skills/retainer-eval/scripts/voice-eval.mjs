import { Resolver } from 'node:dns/promises';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import twilio from 'twilio';
import { WebSocketServer, WebSocket } from 'ws';
import { connectLivePersona } from './live-persona.mjs';

process.umask(0o077);
const [mode, casePath, profilePath, workspace, runId, runDirectory, scope] = process.argv.slice(2);
assert.ok(scope === undefined || scope === "--voice-probe", "Unknown voice scope");
assert.ok(['check', 'dial', 'answer'].includes(mode) && casePath && profilePath && workspace && runId && runDirectory,
  'Usage: node voice-eval.mjs check|dial|answer CASE PROFILE WORKSPACE RUN_ID PRIVATE_RUN_DIR');
execFileSync('python3', [fileURLToPath(new URL('./eval-session.py', import.meta.url)), 'check',
  '--profile', profilePath, '--workspace', workspace, '--run-id', runId, ...(scope ? [scope] : [])], { stdio: 'inherit' });
const profile = JSON.parse(readFileSync(profilePath, 'utf8'));
const scenario = JSON.parse(readFileSync(casePath, 'utf8'));
const testNumber = profile.phone;
const workspaceNumber = scenario.workspace_number;
assert.equal(profile.voice.adapter, 'twilio');
assert.equal(scenario.workspace_id, workspace, 'Case is for a different workspace');
assert.ok(/^\+[1-9][0-9]{7,14}$/.test(workspaceNumber) && workspaceNumber !== testNumber, 'Invalid workspace line');
assert.ok(/^[-a-zA-Z0-9_]+$/.test(scenario.id), 'Invalid scenario ID');
const adaptive = scenario.persona !== undefined;
const turns = adaptive ? [] : scenario.turns?.map(turn => typeof turn === 'string' ? { text: turn } : turn);
if (adaptive) {
  assert.ok(typeof scenario.persona.instructions === 'string' && scenario.persona.instructions.length > 0 && scenario.persona.instructions.length <= 8000);
  assert.ok(typeof scenario.persona.voice === 'string' && scenario.persona.voice, 'Set a GPT-Live voice');
  assert.ok(typeof scenario.finishAfterCustomer === 'string' && scenario.finishAfterCustomer, 'Set a spoken customer farewell pattern');
  assert.ok(!scenario.turns, 'Choose persona or scripted turns');
} else {
  assert.ok(Array.isArray(turns) && turns.length > 0 && turns.length <= 8);
  assert.ok(turns.every(turn => typeof turn.text === 'string' && turn.text.length > 0 && turn.text.length < 1000));
  assert.ok(typeof scenario.say_voice === 'string' && scenario.say_voice, 'Set the macOS speech voice');
}
for (const gate of [...turns.map(turn => turn.after), scenario.finishAfter, scenario.finishAfterCustomer, ...(scenario.mustHear ?? []), ...(scenario.mustSay ?? [])].filter(Boolean)) {
  assert.equal(typeof gate, 'string');
  new RegExp(gate, 'iu');
}
assert.ok(!scenario.timeoutMs || (Number.isInteger(scenario.timeoutMs) && scenario.timeoutMs >= 1000 && scenario.timeoutMs <= 300000));
assert.ok(typeof scenario.language === 'string' && /^[a-z]{2}$/.test(scenario.language), 'Set the transcription language');
assert.ok(typeof profile.voice.idle_webhook_url === 'string' && ['POST', 'GET'].includes(profile.voice.idle_webhook_method), 'Configure the evaluator line idle webhook');
if (mode === 'check') {
  console.log('Case and active identity claim validated without provider effects.');
  process.exit(0);
}
if (adaptive || scenario.finishAfter || scenario.mustHear?.length || turns.some((turn) => turn.after)) {
  assert.ok(process.env.OPENAI_API_KEY, 'Speech assertions require transcription');
}

const id = randomUUID();
const output = resolve(runDirectory, new Date().toISOString().replace(/[:.]/g, '-') + '-' + scenario.id + '-' + id);
mkdirSync(output, { recursive: true, mode: 0o700 });
const log = (event, details = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...details }));

let credentials;
if (process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
  credentials = { twilio_account_sid: process.env.TWILIO_ACCOUNT_SID, twilio_auth_token: process.env.TWILIO_AUTH_TOKEN };
} else {
  assert.ok(profile.voice.aws_secret_id, 'Configure Twilio credentials or a profile secret reference');
  credentials = JSON.parse(execFileSync('aws', ['secretsmanager', 'get-secret-value', '--secret-id', profile.voice.aws_secret_id,
    '--query', 'SecretString', '--output', 'text'], { encoding: 'utf8' }));
}
const { twilio_account_sid: account, twilio_auth_token: token } = credentials;
assert.ok(account && token, 'Twilio credentials unavailable');
const client = twilio(account, token);

function synthesize(text, index) {
  const aiff = join(output, `customer-${index}.aiff`);
  const ulaw = join(output, `customer-${index}.ulaw`);
  execFileSync('say', ['-v', scenario.say_voice, '-o', aiff, text]);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', aiff, '-ar', '8000', '-ac', '1', '-f', 'mulaw', ulaw]);
  return readFileSync(ulaw);
}
const clips = turns.map((turn, index) => synthesize(turn.text, index));

function rms(buffer) {
  let sum = 0;
  for (const byte of buffer) {
    const u = (~byte) & 255;
    const t = (((u & 15) << 3) + 132) << ((u & 112) >> 4);
    const value = (u & 128) ? 132 - t : t - 132;
    sum += value * value;
  }
  return Math.sqrt(sum / Math.max(buffer.length, 1));
}

async function transcribeAudio(bytes, name) {
  const raw = join(output, name + '.ulaw');
  const wav = join(output, name + '.wav');
  writeFileSync(raw, bytes);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'mulaw', '-ar', '8000', '-ac', '1', '-i', raw, wav]);
  if (!process.env.OPENAI_API_KEY) return null;
  const form = new FormData();
  form.set('file', new Blob([readFileSync(wav)], { type: 'audio/wav' }), name + '.wav');
  form.set('model', 'gpt-4o-mini-transcribe');
  form.set('language', scenario.language);
  const response = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.OPENAI_API_KEY }, body: form, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error('Transcription HTTP ' + response.status);
  return (await response.json()).text;
}

let publicOrigin, callSid, stream, dialSid;
let backup;
let tunnel;
let finish;
let settled = false;
const ended = new Promise((resolve) => { finish = resolve; });
const remoteAudio = [];
const generatedAudio = [];
let live;
let liveFailure;
let liveEvidence;
let farewellPlayed = false;
let voiceRouteRestored = false;
const customerTurns = [];
const heardTurns = [];
const playedTurns = new Set();
let outcome = null;
function complete(reason) {
  if (settled) return;
  settled = true;
  outcome = reason;
  if (stream?.readyState === WebSocket.OPEN) stream.close();
  finish();
}
const sockets = new WebSocketServer({ noServer: true, maxPayload: 16_384 });
const mediaPath = '/media/' + id;
const voicePath = '/voice/' + id;
function twiml() {
  const response = new twilio.twiml.VoiceResponse();
  const mediaURL = new URL(mediaPath, publicOrigin);
  mediaURL.protocol = 'wss:';
  response.connect().stream({ url: mediaURL.href }).parameter({ name: 'evalId', value: id });
  response.hangup();
  return response.toString();
}

const server = createServer(async (request, response) => {
  if (request.method !== 'POST' || request.url !== voicePath || mode !== 'answer') {
    response.writeHead(404).end();
    return;
  }
  try {
    let body = '';
    for await (const chunk of request) {
      body += chunk;
      if (body.length > 20_000) throw new Error('oversized callback');
    }
    const fields = Object.fromEntries(new URLSearchParams(body));
    const sig = request.headers['x-twilio-signature'];
    if (!sig || !twilio.validateRequest(token, sig, publicOrigin + voicePath, fields)) {
      response.writeHead(403).end();
      return;
    }
    if (fields.From !== workspaceNumber || fields.To !== testNumber || callSid) {
      response.writeHead(200, { 'Content-Type': 'text/xml' }).end('<Response><Reject/></Response>');
      return;
    }
    callSid = fields.CallSid;
    log('incoming-call', { callSid });
    response.writeHead(200, { 'Content-Type': 'text/xml' }).end(twiml());
  } catch { response.writeHead(400).end(); }
});
server.on('upgrade', (request, socket, head) => {
  const sig = request.headers['x-twilio-signature'];
  const publicURL = new URL(mediaPath, publicOrigin);
  publicURL.protocol = 'wss:';
  if (request.url !== mediaPath || !sig || stream || ![publicURL.href, publicURL.href + '/'].some((url) => twilio.validateRequest(token, sig, url, {}))) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  sockets.handleUpgrade(request, socket, head, (ws) => sockets.emit('connection', ws));
});

sockets.on('connection', (ws) => {
  stream = ws;
  let streamSid;
  let lastGeneratedVoice = 0;
  let farewellMark = null;
  let farewellRequested = false;
  let playing = false;
  let evaluating = false;
  let segment = [];
  let heardSincePatient = "";
  let heardMs = 0;
  let lastVoice = 0;
  let listeningSince = Date.now();
  let next = 0;
  let conversationEnded = false;
  const send = (event, content) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ event, streamSid, ...content }));
  };
  const playNext = () => {
    if (!streamSid || playing || conversationEnded) return;
    if (next === clips.length) { complete('conversation_complete'); return; }
    playing = true;
    heardMs = 0;
    segment = [];
    heardSincePatient = '';
    const turn = next++;
    customerTurns.push({ index: turn, at: new Date().toISOString(), text: turns[turn].text });
    log('customer-turn', { index: turn, text: turns[turn].text });
    const clip = clips[turn];
    for (let start = 0; start < clip.length; start += 1600) {
      send('media', { media: { payload: clip.subarray(start, start + 1600).toString('base64') } });
    }
    send('mark', { mark: { name: `customer-${turn}` } });
  };
  const respondAfterSpeech = async () => {
    const gate = next === clips.length ? scenario.finishAfter : turns[next]?.after;
    if (!gate) { playNext(); return; }
    evaluating = true;
    const audio = Buffer.concat(segment);
    segment = [];
    heardMs = 0;
    try {
      const transcript = await transcribeAudio(audio, 'workspace-turn-' + heardTurns.length);
      heardTurns.push({ beforePatientTurn: next, transcript });
      log('workspace-turn', { beforePatientTurn: next, transcript });
      heardSincePatient += ' ' + transcript;
      if (new RegExp(gate, 'iu').test(heardSincePatient) && !settled) playNext();
    } catch (error) {
      log('turn-transcription-error', { message: error.message });
      complete('turn_transcription_failed');
    } finally { evaluating = false; }
  };
  const interval = setInterval(() => {
    if (!streamSid || settled) return;
    const now = Date.now();
    if (adaptive) {
      if (farewellRequested && !farewellMark && lastGeneratedVoice && now - lastGeneratedVoice >= 1200) {
        farewellMark = randomUUID();
        send('mark', { mark: { name: farewellMark } });
      }
      return;
    }
    if (playing || evaluating) return;
    if (heardMs >= 240 && now - lastVoice >= 1100) {
      void respondAfterSpeech();
    } else if (next === clips.length && now - listeningSince > 15_000) {
      complete(scenario.finishAfter ? 'finish_wait_timeout' : 'farewell_timeout');
    } else if (next < clips.length && now - listeningSince > 22_000) {
      complete('waiting_for_workspace_speech');
    }
  }, 100);
  ws.on('message', (raw) => {
    try {
      const message = JSON.parse(raw.toString());
      if (message.event === 'start') {
        assert.equal(message.start.accountSid, account);
        assert.equal(message.start.customParameters.evalId, id);
        const expected = mode === 'answer' ? callSid : dialSid;
        if (expected) assert.equal(message.start.callSid, expected);
        assert.ok(!streamSid);
        streamSid = message.start.streamSid;
        callSid = message.start.callSid;
        log('media-connected', { callSid });
        listeningSince = Date.now();
        if (adaptive) {
          assert.equal(message.start.mediaFormat.encoding, 'audio/x-mulaw');
          assert.equal(message.start.mediaFormat.sampleRate, 8000);
          live = connectLivePersona({
            scenario,
            onAudio(payload) {
              if (settled) return;
              const bytes = Buffer.from(payload, 'base64');
              generatedAudio.push(bytes);
              if (rms(bytes) > 380) {
                lastGeneratedVoice = Date.now();
                // If speech resumes after the mark, the mark no longer represents the end.
                farewellMark = null;
              }
              send('media', { media: { payload } });
            },
            onEvent(event, details) {
              log(event, details);
              if (event === 'live-transcript' && details.speaker === 'customer') {
                const transcript = live.evidence.transcript.filter(fragment => fragment.speaker === 'customer').map(fragment => fragment.delta).join('');
                farewellRequested = new RegExp(scenario.finishAfterCustomer, 'iu').test(transcript);
              }
            },
            onFailure(message) {
              liveFailure = message;
              log('live-failure', { message });
              complete('live_error');
            },
          });
        } else if (scenario.customerSpeaksFirst) setTimeout(playNext, 700);
      } else if (message.event === 'media' && streamSid) {
        const audio = Buffer.from(message.media.payload, 'base64');
        remoteAudio.push(audio);
        if (adaptive) { live.audio(message.media.payload); return; }
        if (!playing) segment.push(audio);
        if (!playing && rms(audio) > 380) {
          heardMs += audio.length / 8;
          lastVoice = Date.now();
        }
      } else if (message.event === 'mark' && adaptive && message.mark.name === farewellMark) {
        farewellPlayed = true;
        complete('customer_farewell');
      } else if (message.event === 'mark' && !adaptive && message.mark.name === `customer-${next-1}`) {
        playedTurns.add(next - 1);
        playing = false;
        heardMs = 0;
        segment = [];
        listeningSince = Date.now();
      } else if (message.event === 'stop') {
        conversationEnded = true;
        complete(adaptive ? 'workspace_hung_up' : next === clips.length ? 'workspace_hung_up_after_script' : 'workspace_hung_up_early');
      }
    } catch (error) {
      log('media-error', { message: error.message });
      complete('media_error');
    }
  });
  ws.on('close', () => { clearInterval(interval); complete(adaptive ? 'socket_closed' : next === clips.length ? 'socket_closed_after_script' : 'socket_closed_early'); });
  ws.on('error', () => complete('socket_error'));
});

async function openTunnel(port) {
  tunnel = spawn('cloudflared', ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  return Promise.race([
    new Promise((resolve, reject) => {
      const parse = (chunk) => {
        const match = chunk.toString().match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (match) resolve(match[0]);
      };
      tunnel.stdout.on('data', parse);
      tunnel.stderr.on('data', parse);
      tunnel.once('error', reject);
      tunnel.once('exit', (code) => reject(new Error(`Tunnel exited ${code}`)));
    }),
    delay(30_000).then(() => { throw new Error('Tunnel did not start'); }),
  ]);
}
// A quick tunnel announces its hostname before it resolves. Twilio drops a call
// whose stream URL does not resolve yet (error 11100). Ask a public resolver, so
// that this computer does not cache the early miss.
async function tunnelReady(origin) {
  const resolver = new Resolver();
  resolver.setServers(['1.1.1.1', '8.8.8.8']);
  for (let attempt = 0; attempt < 30; attempt++) {
    if (await resolver.resolve4(new URL(origin).hostname).then((found) => found.length, () => 0)) {
      await delay(3000);
      return;
    }
    await delay(1000);
  }
  throw new Error('Tunnel hostname did not resolve');
}
async function restore() {
  if (!backup) return;
  const current = await client.incomingPhoneNumbers(backup.sid).fetch();
  if (current.voiceUrl === backup.voiceUrl && current.voiceMethod === backup.voiceMethod) { voiceRouteRestored = true; return; }
  if (current.voiceUrl !== publicOrigin + voicePath) {
    throw new Error('Test line was changed concurrently; its previous webhook was not restored.');
  }
  await client.incomingPhoneNumbers(backup.sid).update({ voiceUrl: backup.voiceUrl, voiceMethod: backup.voiceMethod });
  const restored = await client.incomingPhoneNumbers(backup.sid).fetch();
  assert.equal(restored.voiceUrl, backup.voiceUrl, 'Restored voice webhook URL differs');
  assert.equal(restored.voiceMethod, backup.voiceMethod, 'Restored voice webhook method differs');
  voiceRouteRestored = true;
  log('test-webhook-restored');
}
let transportFailure;
let callDetails;
const timeout = setTimeout(() => complete('evaluation_timeout'), scenario.timeoutMs ?? (mode === 'dial' ? 120_000 : 180_000));
process.once('SIGINT', () => complete('interrupted'));
process.once('SIGTERM', () => complete('interrupted'));
try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  publicOrigin = await openTunnel(server.address().port);
  await tunnelReady(publicOrigin);
  const [line] = await client.incomingPhoneNumbers.list({ phoneNumber: testNumber, limit: 1 });
  assert.ok(line && line.phoneNumber === testNumber && line.capabilities.voice, 'Evaluator voice number is not owned by this account');
  assert.ok(line.voiceUrl === profile.voice.idle_webhook_url && line.voiceMethod === profile.voice.idle_webhook_method,
    'Evaluator line idle webhook differs from the configured route');
  assert.ok(!line.voiceApplicationSid && !line.trunkSid, 'Evaluator line is routed elsewhere');
  if (settled) throw new Error('Evaluation stopped before call setup');
  if (mode === 'dial') {
    const call = await client.calls.create({
      from: testNumber, to: workspaceNumber, twiml: twiml(), timeLimit: 120, timeout: 25,
    });
    dialSid = call.sid;
    log('dialed-workspace', { callSid: dialSid });
    const poll = setInterval(async () => {
      try {
        if (settled || stream) return;
        const current = await client.calls(dialSid).fetch();
        if (['completed','failed','busy','no-answer','canceled'].includes(current.status)) complete('call_' + current.status);
      } catch { /* final status checked after completion */ }
    }, 2500);
    try { await ended; } finally { clearInterval(poll); }
  } else {
    backup = { sid: line.sid, voiceUrl: line.voiceUrl, voiceMethod: line.voiceMethod };
    writeFileSync(join(output, 'voice-route-backup.json'), JSON.stringify({
      ...backup, number: testNumber, temporaryUrl: publicOrigin + voicePath
    }, null, 2) + '\n');
    await client.incomingPhoneNumbers(line.sid).update({ voiceUrl: publicOrigin + voicePath, voiceMethod: 'POST' });
    log('ready-for-workspace-call', { testNumber, workspaceNumber });
    await ended;
  }
} catch (error) {
  transportFailure = error.message;
  log('failure', { message: transportFailure });
  complete('transport_error');
} finally {
  clearTimeout(timeout);
  const liveClosed = live?.close();
  const activeSid = callSid ?? dialSid;
  if (activeSid) {
    try {
      const call = await client.calls(activeSid).fetch();
      if (['queued','ringing','in-progress'].includes(call.status)) await client.calls(activeSid).update({ status: call.status === 'queued' || call.status === 'ringing' ? 'canceled' : 'completed' });
      await delay(1500);
      const final = await client.calls(activeSid).fetch();
      callDetails = { sid: final.sid, status: final.status, duration: final.duration, from: final.from, to: final.to };
    } catch (error) { log('call-status-error', { message: error.message }); }
  }
  try { await restore(); } catch (error) { transportFailure = error.message; log('restore-error', { message: error.message }); }
  sockets.close();
  server.closeAllConnections();
  server.close();
  tunnel?.kill('SIGTERM');
  liveEvidence = await liveClosed;
}

let transcript = null;
let transcriptionError = null;
const bytes = Buffer.concat(remoteAudio);
if (bytes.length > 8000) {
  try {
    transcript = await transcribeAudio(bytes, 'workspace');
    log('workspace-transcript', { transcript });
  } catch (error) { transcriptionError = error.message; }
}
let customerTranscript = null;
if (adaptive && generatedAudio.length) {
  try {
    customerTranscript = await transcribeAudio(Buffer.concat(generatedAudio), 'customer');
    log('customer-transcript', { transcript: customerTranscript });
  } catch (error) { transcriptionError = error.message; }
}
const checks = [
  { name: 'PSTN call completed', pass: callDetails?.status === 'completed' },
  ...(mode === 'answer' ? [{ name: 'Evaluator voice route restored', pass: voiceRouteRestored }] : []),
  { name: 'Correct PSTN endpoints', pass: callDetails?.from === (mode === 'dial' ? testNumber : workspaceNumber) && callDetails?.to === (mode === 'dial' ? workspaceNumber : testNumber) },
  { name: 'Workspace audio captured', pass: bytes.length > 8000 },
  ...(adaptive ? [
    { name: 'GPT-Live 1.2 session finalized', pass: liveEvidence?.model === 'gpt-live-1.2' && liveEvidence.finalized },
    { name: 'Workspace speech independently transcribed', pass: !!transcript?.trim() },
    { name: 'Customer speech independently transcribed', pass: !!customerTranscript?.trim() },
    { name: 'Both speakers in live transcript', pass: ['workspace', 'customer'].every(speaker => liveEvidence?.transcript.some(fragment => fragment.speaker === speaker && fragment.delta.trim())) },
    { name: 'Observed farewell', pass: customerTranscript !== null && new RegExp(scenario.finishAfterCustomer, 'iu').test(customerTranscript) },
    { name: 'Farewell playback acknowledged', pass: farewellPlayed },
  ] : [{ name: 'Customer script fully played', pass: playedTurns.size === clips.length }]),
  ...(scenario.finishAfter ? [{ name: 'Final spoken acknowledgement', pass: transcript !== null && new RegExp(scenario.finishAfter, 'iu').test(transcript) }] : []),
  ...(scenario.mustHear ?? []).map(entry => ({ name: 'Heard: ' + entry, pass: transcript !== null && new RegExp(entry, 'iu').test(transcript) })),
  ...(scenario.mustSay ?? []).map(entry => ({ name: 'Said: ' + entry, pass: customerTranscript !== null && new RegExp(entry, 'iu').test(customerTranscript) })),
];
const result = {
  case: scenario.id, workspace, runId, mode, scope: scope ? 'voice-probe' : 'workspace-eval', outcome,
  call: callDetails ?? null, customerTurns, playedTurns: [...playedTurns], heardTurns, workspaceAudioSeconds: bytes.length / 8000,
  transcript, customerTranscript, live: liveEvidence, liveFailure, farewellPlayed, voiceRouteRestored, transcriptionError, transportFailure, checks,
  pass: !transportFailure && !transcriptionError && !liveFailure && checks.every(({ pass }) => pass),
};
writeFileSync(join(output, 'report.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
log('result', { pass: result.pass, report: join(output, 'report.json'), outcome, checks });
process.exitCode = result.pass ? 0 : 1;
