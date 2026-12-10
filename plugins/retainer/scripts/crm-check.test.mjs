import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LOG_MAX_BYTES } from './turn.mjs';

// Runs crm-check.mjs as Claude Code does, with a fake `claude` on PATH that
// answers as the person's sign-in or an API key would. FAKE_CLAUDE says what
// works: "sign-in", "key" or "both"; "none" means not signed in and the key
// refused; "outage" means the sign-in is fine but the API is down.
// FAKE_PAD lengthens the sign-in's error.

const script = join(dirname(fileURLToPath(import.meta.url)), 'crm-check.mjs');
const root = mkdtempSync(join(tmpdir(), 'retainer-crm-check-'));
after(() => rmSync(root, { recursive: true, force: true }));

const bin = join(root, 'bin');
mkdirSync(bin);
writeFileSync(
  join(bin, 'claude'),
  `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const mode = process.env.FAKE_CLAUDE;
const key = Boolean(process.env.ANTHROPIC_API_KEY);
appendFileSync(process.env.FAKE_CLAUDE_CALLS, key ? 'key\\n' : 'sign-in\\n');
const works = mode === 'both' || mode === (key ? 'key' : 'sign-in');
const error = key
  ? 'API Error: 400 refused for this key'
  : mode === 'outage'
    ? 'API Error: 500 down'
    : 'Not logged in · Please run /login' + 'x'.repeat(Number(process.env.FAKE_PAD || 0));
process.stdin.resume();
process.stdin.on('end', () => {
  if (works) {
    console.log(JSON.stringify({ result: '', structured_output: { log: false, what: '' } }));
  } else {
    console.log(JSON.stringify({ is_error: true, result: error }));
    process.exit(1);
  }
});
`,
);
chmodSync(join(bin, 'claude'), 0o755);

const long = 'Dana from Acme said they will renew in March, at the same price. '.repeat(4);
let runs = 0;

/** Runs one check on a fresh turn; its exit code, stderr and the fake's calls. */
function check({ data, session = 's1', mode, key, pad }) {
  runs++;
  const promptId = `p${runs}`;
  const transcript = join(root, `t${runs}.jsonl`);
  writeFileSync(
    transcript,
    [
      { type: 'user', message: { content: long }, promptId },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Noted.' }] } },
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n'),
  );
  const calls = join(root, `calls${runs}`);
  writeFileSync(calls, '');
  const env = {
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    HOME: root,
    CLAUDE_PLUGIN_DATA: data,
    FAKE_CLAUDE: mode,
    FAKE_CLAUDE_CALLS: calls,
  };
  if (key) env.ANTHROPIC_API_KEY = key;
  if (pad) env.FAKE_PAD = String(pad);
  const result = spawnSync(process.execPath, [script], {
    env,
    input: JSON.stringify({
      session_id: session,
      transcript_path: transcript,
      prompt_id: promptId,
    }),
    encoding: 'utf8',
  });
  return {
    code: result.status,
    stderr: result.stderr,
    calls: readFileSync(calls, 'utf8').split('\n').filter(Boolean),
  };
}

const dataDir = () => mkdtempSync(join(root, 'data-'));
const log = (data) => readFileSync(join(data, 'crm-check.log'), 'utf8');

describe('crm-check', () => {
  it("checks on the person's sign-in even when the environment has an API key", () => {
    const data = dataDir();
    const result = check({ data, mode: 'sign-in', key: 'project-key' });
    assert.equal(result.code, 0);
    assert.deepEqual(result.calls, ['sign-in']);
    assert.match(log(data), / s1 no: -\n$/);
  });

  it('falls back to the API key when Claude Code is not signed in', () => {
    const data = dataDir();
    const result = check({ data, mode: 'key', key: 'only-key' });
    assert.equal(result.code, 0);
    assert.deepEqual(result.calls, ['sign-in', 'key']);
    assert.match(log(data), / s1 no: -\n$/);
  });

  it('does not run on the API key when the sign-in fails for another reason', () => {
    const data = dataDir();
    const result = check({ data, mode: 'outage', key: 'project-key' });
    assert.equal(result.code, 0);
    assert.deepEqual(result.calls, ['sign-in']);
    assert.match(log(data), /s1 classifier failed: API Error: 500 down\n$/);
  });

  it('logs both failures, each cut short, when neither works', () => {
    const data = dataDir();
    check({ data, mode: 'none', key: 'bad-key', pad: 2000 });
    assert.match(
      log(data),
      /s1 classifier failed: Not logged in.*x \| with the API key: API Error: 400/,
    );
  });

  it("warns in a session whose checks keep failing, though another session's pass", () => {
    const data = dataDir();
    for (let i = 0; i < 2; i++) {
      assert.equal(check({ data, session: 'broken', mode: 'outage' }).code, 0);
      assert.equal(check({ data, session: 'working', mode: 'both' }).code, 0);
    }
    const third = check({ data, session: 'broken', mode: 'outage' });
    assert.equal(third.code, 2);
    assert.match(third.stderr, /failed on the last 3 turns/);
  });

  it('says an expired sign-in once a day, even when an API key passes in between', () => {
    const data = dataDir();
    const first = check({ data, session: 'a', mode: 'none' });
    assert.equal(first.code, 2);
    assert.match(first.stderr, /claude auth login/);
    assert.equal(check({ data, session: 'b', mode: 'key', key: 'project-key' }).code, 0);
    assert.equal(check({ data, session: 'a', mode: 'none' }).code, 0);
  });

  it('moves the log aside once it passes its limit', () => {
    const data = dataDir();
    const old = `${'x'.repeat(99)}\n`.repeat(LOG_MAX_BYTES / 100 + 100);
    writeFileSync(join(data, 'crm-check.log'), old);
    check({ data, mode: 'both' });
    assert.equal(readFileSync(join(data, 'crm-check.log.1'), 'utf8'), old);
    assert.match(log(data), /^\S+ s1 no: -\n$/);
    assert.ok(!existsSync(join(data, `state.json.${process.pid}`)));
  });
});
