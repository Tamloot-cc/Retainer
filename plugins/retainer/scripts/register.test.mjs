// Runs the hooks module with stand-ins for Claude Code's `on` and `$`,
// so `npm test` (and CI, which has no Claude Code) covers the indicator.
// hooks/register.test.ts runs the same check inside Claude Code's own test
// harness: `claude plugin test plugins/retainer`.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { register } from '../hooks/register.ts';

function footerHook() {
  const hooks = [];
  register((event, matcher, hook) => {
    hooks.push({ event, matcher, hook });
    return { catch: () => {} };
  });
  const found = hooks.find((x) => x.event === 'ui.render' && x.matcher.component === 'SessionMode');
  assert.ok(found, 'hooks the SessionMode footer');
  return found.hook;
}

const element = (type) => (props) => ({ type, ...props });
const $ = { ui: { resolve: () => ({ Box: element('Box'), Text: element('Text') }) } };

test('with no other modes, the footer is the retainer dot', async () => {
  const tree = await footerHook()($, { props: { modes: [] } }, () => {
    throw new Error('should not draw the engine footer');
  });
  assert.equal(tree.type, 'Text');
  assert.equal(tree.children, '● retainer');
});

test('with other modes, the dot follows them', async () => {
  const tree = await footerHook()($, { props: { modes: ['focus'] } }, () => 'engine-modes');
  assert.equal(tree.type, 'Box');
  assert.equal(tree.children[0], 'engine-modes');
  assert.equal(tree.children[1].children, '● retainer');
});
