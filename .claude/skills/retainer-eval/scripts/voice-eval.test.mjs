import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';

const execute = promisify(execFile);
const sessionScript = fileURLToPath(new URL('./eval-session.py', import.meta.url));
const voiceScript = fileURLToPath(new URL('./voice-eval.mjs', import.meta.url));

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'retainer-eval-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const profile = JSON.parse(await readFile(new URL('../references/identity.example.json', import.meta.url), 'utf8'));
  profile.email = profile.mail.address = 'eval@example.org';
  const verifiedAt = new Date().toISOString();
  for (const [channel, capabilities] of [
    ['whatsapp', ['send', 'receive']],
    ['voice', ['dial', 'answer', 'two-way-audio']],
    ['mail', ['send', 'receive']],
  ]) {
    profile[channel].capabilities = capabilities;
    profile[channel].verified_at = verifiedAt;
  }
  const fullProfile = join(directory, 'identity.json');
  const probeProfile = join(directory, 'probe.json');
  await writeFile(fullProfile, JSON.stringify(profile));
  await writeFile(probeProfile, JSON.stringify({ phone: profile.phone, voice: profile.voice }));
  const env = { ...process.env, XDG_CONFIG_HOME: directory };
  delete env.OPENAI_API_KEY;
  delete env.TWILIO_ACCOUNT_SID;
  delete env.TWILIO_AUTH_TOKEN;

  async function run(command, args) {
    try {
      const { stdout } = await execute(command, args, { env });
      return { code: 0, output: stdout };
    } catch (error) {
      if (typeof error.code !== 'number') throw error;
      return { code: error.code, output: error.stderr };
    }
  }
  function session(command, { profilePath = fullProfile, runId = 'run-one', workspace = 'WORKSPACE_ID', probe = false } = {}) {
    return run('python3', [sessionScript, command, '--profile', profilePath, '--workspace', workspace,
      '--run-id', runId, ...(probe ? ['--voice-probe'] : [])]);
  }
  return { directory, profile, fullProfile, probeProfile, run, session };
}

test('full profile requires verified channels on the same identity', async t => {
  const { session, profile, fullProfile, probeProfile } = await fixture(t);
  assert.equal((await session('validate')).code, 0);
  assert.notEqual((await session('validate', { profilePath: probeProfile })).code, 0);
  assert.equal((await session('validate', { profilePath: probeProfile, probe: true })).code, 0);

  profile.whatsapp.phone = '+15550100299';
  await writeFile(fullProfile, JSON.stringify(profile));
  assert.match((await session('validate')).output, /shared evaluator identity/);
});

test('competing runs share one exclusive phone claim across scopes', async t => {
  const { session, probeProfile } = await fixture(t);
  const full = { runId: 'full' };
  const probe = { runId: 'probe', profilePath: probeProfile, probe: true };
  const results = await Promise.all([session('claim', full), session('claim', probe)]);
  assert.deepEqual(results.map(result => result.code).sort(), [0, 1]);
  const [winner, loser] = results[0].code === 0 ? [full, probe] : [probe, full];
  assert.equal((await session('check', winner)).code, 0);
  assert.notEqual((await session('check', { ...winner, workspace: 'OTHER' })).code, 0);
  assert.notEqual((await session('release', loser)).code, 0);
  assert.equal((await session('release', winner)).code, 0);
  assert.equal((await session('claim', loser)).code, 0);
  assert.equal((await session('release', loser)).code, 0);
});

test('voice preflight supports adaptive and scripted cases without provider effects', async t => {
  const { directory, probeProfile, profile, run, session } = await fixture(t);
  const claim = { profilePath: probeProfile, probe: true };
  assert.equal((await session('claim', claim)).code, 0);
  const output = join(directory, 'runs');
  const casePath = join(directory, 'case.json');
  const check = (probe = true) => run(process.execPath, [
    voiceScript, 'check', casePath, probeProfile, 'WORKSPACE_ID', 'run-one', output,
    ...(probe ? ['--voice-probe'] : []),
  ]);

  for (const example of ['live-voice-case.example.json', 'voice-case.example.json']) {
    const scenario = JSON.parse(await readFile(new URL('../references/' + example, import.meta.url), 'utf8'));
    await writeFile(casePath, JSON.stringify(scenario));
    assert.equal((await check()).code, 0);
    assert.notEqual((await check(false)).code, 0);
    scenario.workspace_number = profile.phone;
    await writeFile(casePath, JSON.stringify(scenario));
    assert.notEqual((await check()).code, 0);
  }
  assert.equal(existsSync(output), false);
  assert.equal((await session('release', claim)).code, 0);
});
