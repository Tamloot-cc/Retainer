import { expect, it } from 'vitest';
import { createUiI18n } from '../locales/i18n.js';
import { cliHistoryWords } from './cli-history.js';

it('renders new history in either language and preserves legacy entries and undo commands', () => {
  const i18n = createUiI18n('en');
  const legacy = {
    kind: 'Historical action',
    detail: 'Historical details',
    undo: 'Original command',
  };
  const item = {
    ...legacy,
    presentation: {
      event: { type: 'renamed_workspace' as const, before: 'Acme', after: 'דנה Levi' },
      undo: { kind: 'command' as const, command: 'retainer workspace rename Acme --workspace abc' },
    },
  };
  expect(cliHistoryWords(i18n, item)).toMatchObject({
    kind: 'Renamed workspace',
    detail: 'Renamed \u2068Acme\u2069 to \u2068דנה Levi\u2069',
    command: item.presentation.undo.command,
  });
  i18n.activate('he');
  expect(cliHistoryWords(i18n, item)).toMatchObject({
    kind: 'שם סביבת העבודה שונה',
    detail: 'השם שונה מ־\u2068Acme\u2069 ל־\u2068דנה Levi\u2069',
    command: item.presentation.undo.command,
  });
  expect(cliHistoryWords(i18n, legacy)).toEqual({ ...legacy, command: null });
});

it.each([
  { event: { type: 'future_event' }, undo: { kind: 'irreversible' } },
  {
    event: { type: 'schema_change', outcome: 'future_outcome', id: 'abc' },
    undo: { kind: 'irreversible' },
  },
  { event: { type: 'workspace_agent_write' }, undo: { kind: 'future_undo' } },
])(
  'keeps the stored description when a newer server returns unknown notice data',
  (presentation) => {
    const i18n = createUiI18n('he');
    const legacy = { kind: 'New event', detail: 'Original detail', undo: 'Original undo' };
    const item = {
      ...legacy,
      presentation,
    } as unknown as Parameters<typeof cliHistoryWords>[1];
    expect(cliHistoryWords(i18n, item)).toMatchObject({ ...legacy, command: null });
  },
);
