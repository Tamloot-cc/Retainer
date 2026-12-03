import { expect, test } from 'claude-code/testing';

test('a new session pins the retainer indicator', async ($, on) => {
  const shown: (string | undefined)[] = [];
  on('ui.status', (_, e) => {
    shown.push(e.text);
    return { value: undefined };
  });
  on('session.start', (_, e) => ({ cwd: e.cwd }));

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true });

  expect(shown).toEqual(['● retainer']);
});
