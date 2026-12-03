import { expect, test } from 'claude-code/testing';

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

test('pressing the indicator opens /mcp', async ($, on) => {
  const ran: string[] = [];
  on('state.get', () => servers('needs-auth'));
  on('command.run', (_, e) => {
    ran.push(e.command);
    return { text: '' };
  });

  const ui = await $.ui.mount({ ...FOOTER, surface: 'terminal' });
  await ui.press({ key: 'retainer' });
  await ui.unmount();

  expect(ran).toEqual(['mcp']);
});
