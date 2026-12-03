// Runs the hooks module with stand-ins for Claude Code's `on` and `$`, so
// `npm test` (and CI, which has no Claude Code) covers the indicator.
// hooks/register.test.ts runs the same checks inside Claude Code's own test
// harness: `claude plugin test plugins/retainer`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { indicator, register } from '../hooks/register.ts';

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

function engine(state, ran = []) {
  return {
    ui: {
      resolve: () => ({
        Box: element('Box'),
        Text: element('Text'),
        Button: element('Button'),
      }),
      toast: () => {},
    },
    state: {
      get: async () => ({
        value: [{ name: 'plugin:retainer:retainer', scope: 'plugin', state }],
        version: 1,
      }),
    },
    command: {
      run: async (input) => {
        ran.push(input.command);
        return { text: '' };
      },
    },
  };
}

test('each server state has its own look', () => {
  assert.deepEqual(indicator('connected'), {
    text: '● retainer',
    color: 'green',
  });
  assert.equal(indicator(undefined).text, '● retainer');
  assert.equal(indicator('needs-auth').color, 'yellow');
  assert.equal(indicator('failed').color, 'red');
});

test('the dot follows what the rest of the chain draws, even with no modes', async () => {
  const tree = await footerHook()(engine('needs-auth'), { props: { modes: [] } }, () => 'below');
  assert.equal(tree.type, 'Box');
  assert.equal(tree.children[0], 'below');
  const dot = tree.children[1];
  assert.equal(dot.type, 'Button');
  assert.equal(dot.children.children, '○ retainer · sign in');
});

test('pressing the dot opens /mcp', async () => {
  const ran = [];
  const tree = await footerHook()(
    engine('connected', ran),
    { props: { modes: [] } },
    () => 'below',
  );
  tree.children[1].onPress();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ran, ['mcp']);
});
