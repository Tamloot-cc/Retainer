import { expect, test } from 'claude-code/testing';

// Run with `claude plugin test plugins/retainer`. Nothing sits beneath the
// plugin here: each hook a test registers stands for the engine, and a call on
// `$` is answered `{ value }`. scripts/register.test.mjs covers the same in
// plain Node for CI.

const FOOTER = {
  plugin: 'retainer',
  component: 'SessionMode',
  props: { modes: [] },
} as const;

const servers = (state: string) => ({
  value: {
    value: [{ name: 'plugin:retainer:retainer', scope: 'plugin', state }],
    version: 1,
  },
});

const pack = (profile: string, label: string, facts: string[], omitted = 0) => ({
  content: [
    {
      type: 'text',
      text: JSON.stringify({
        profile,
        label,
        facts: facts.map((content) => ({ content })),
        omitted: { facts: omitted },
      }),
    },
  ],
  isError: false,
});

const START = { cwd: '/', surface: 'terminal', isInteractive: true } as const;
const COMPOSE = {
  model: 'claude-opus-5-5',
  promptModel: 'claude-opus-5-5',
  surfaces: ['terminal'],
  tools: [],
  outputStyle: null,
  traits: [],
} as const;

for (const [state, text] of [
  ['connected', '● retainer'],
  ['needs-auth', '○ retainer · sign in'],
] as const) {
  test(`${state}: the footer shows "${text}" and keeps what is below`, async ($, on) => {
    on('ui.render', ($, e) => $.ui.resolve(e).Text({ children: 'engine' }));
    on('state.get', () => servers(state));
    for (const surface of ['terminal', 'desktop'] as const) {
      const ui = await $.ui.mount({ ...FOOTER, surface });
      expect((await ui.find({ type: 'Text', text: /retainer/ }))?.text).toBe(text);
      expect((await ui.find({ type: 'Text', text: /engine/ }))?.text).toBe('engine');
      await ui.unmount();
    }
  });
}

test('pressing the indicator opens the Retainer pane', async ($, on) => {
  const opened: string[] = [];
  on('state.get', () => servers('needs-auth'));
  on('ui.panes', () => ({ value: [] }));
  on('ui.open', (_, e) => {
    opened.push(e.id);
    return { value: { isPlaced: true } };
  });

  const ui = await $.ui.mount({ ...FOOTER, surface: 'terminal' });
  await ui.press({ key: 'retainer' });
  await ui.unmount();

  expect(opened).toEqual(['retainer']);
});

test('session start reads both memories, and every request carries them after the cache boundary', async ($, on) => {
  const asked: string[] = [];
  on('command.register', () => ({ value: { command: 'retainer' } }));
  on('ui.status', () => ({ value: undefined }));
  on('clock.sleep', () => new Promise(() => {}));
  on('http.fetch', () => ({ value: { status: 404, ok: false, headers: {}, text: '' } }));
  on('mcp.connect', () => ({ value: { isConnected: true, server: 'plugin:retainer:retainer' } }));
  on('mcp.call', (_, e) => {
    asked.push(`${e.server} ${e.tool} ${e.args.record}`);
    return {
      value:
        e.args.record === 'workspace'
          ? pack('workspace', 'Acme', ['Acme sells robots to farms.'], 2)
          : pack('me', 'Dana', ['Dana prefers short answers.']),
    };
  });
  on('session.start', (_, e) => ({ cwd: e.cwd }));
  on('prompt.compose', () => ({
    sections: [{ id: 'intro', text: 'You are Claude.', scope: 'shared' as const }],
  }));

  await $.session.start(START);
  const first = await $.prompt.compose(COMPOSE);
  const second = await $.prompt.compose(COMPOSE);

  expect(asked).toEqual([
    'plugin:retainer:retainer get_context workspace',
    'plugin:retainer:retainer get_context me',
  ]);
  expect(first.sections.map((s) => s.id)).toEqual(['intro', 'retainer:memory']);
  const memory = first.sections[1];
  expect(memory?.scope).toBe('session');
  expect(memory?.text).toContain('Workspace memory (Acme):\n- Acme sells robots to farms.');
  expect(memory?.text).toContain('(2 more: get_context("workspace")');
  expect(memory?.text).toContain(
    '(Dana); it never goes on shared records:\n- Dana prefers short answers.',
  );
  expect(second).toEqual(first);
});

test('signed out of Retainer, the system prompt is left as the engine composed it', async ($, on) => {
  const engine = { sections: [{ id: 'intro', text: 'You are Claude.', scope: 'shared' as const }] };
  on('command.register', () => ({ value: { command: 'retainer' } }));
  on('ui.status', () => ({ value: undefined }));
  on('clock.sleep', () => new Promise(() => {}));
  on('http.fetch', () => ({ value: { status: 404, ok: false, headers: {}, text: '' } }));
  on('mcp.call', () => ({
    value: { content: [{ type: 'text', text: 'Unauthorized' }], isError: true },
  }));
  on('session.start', (_, e) => ({ cwd: e.cwd }));
  on('prompt.compose', () => engine);

  await $.session.start(START);

  expect(await $.prompt.compose(COMPOSE)).toEqual(engine);
});
