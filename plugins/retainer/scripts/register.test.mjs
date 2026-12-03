// Runs the hooks module with stand-ins for Claude Code's `on` and `$`, so
// `npm test` (and CI, which has no Claude Code) covers the indicator.
// hooks/register.test.ts runs the same check inside Claude Code's own test
// harness: `claude plugin test plugins/retainer`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { register } from '../hooks/register.ts';

test('a new session pins the retainer indicator', async () => {
  const hooks = new Map();
  register((event, hook) => hooks.set(event, hook));

  const shown = [];
  const $ = { ui: { status: (text) => shown.push(text) } };
  const e = { cwd: '/' };
  const result = await hooks.get('session.start')($, e, (passed) => ({
    passed,
  }));

  assert.deepEqual(shown, ['● retainer']);
  assert.equal(result.passed, e, 'passes the event on unchanged');
});
