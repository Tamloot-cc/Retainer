import { expect, test } from 'claude-code/testing';

const FOOTER = {
  plugin: 'retainer',
  component: 'SessionMode',
  props: { modes: [] },
} as const;

test('the footer shows the retainer indicator', async ($) => {
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...FOOTER, surface });
    const dot = await ui.find({ type: 'Text', text: /retainer/ });
    expect(dot?.text).toBe('● retainer');
    await ui.unmount();
  }
});
