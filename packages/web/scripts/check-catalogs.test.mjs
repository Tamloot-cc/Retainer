import assert from 'node:assert/strict';
import test from 'node:test';
import { formatter } from '@lingui/format-po';
import { checkDuplicates } from './check-catalogs.mjs';

async function catalog(path, translation) {
  const entries = await formatter().parse(`msgid "Retry"\nmsgstr "${translation}"\n`, {
    locale: 'he',
    sourceLocale: 'en',
    filename: path,
  });
  return { path, entries };
}

test('coalesces identical generated IDs, rejects conflicting translations', async () => {
  const first = await catalog('shell/he/messages.po', 'ניסיון נוסף');
  const same = await catalog('conversations/he/messages.po', 'ניסיון נוסף');
  const conflict = await catalog('conversations/he/messages.po', 'ניסיון חוזר');
  assert.doesNotThrow(() => checkDuplicates('he', [first, same]));
  assert.throws(
    () => checkDuplicates('he', [first, conflict]),
    /he, .+, Retry[\s\S]*shell\/he\/messages.po: "ניסיון נוסף"[\s\S]*conversations\/he\/messages.po: "ניסיון חוזר"/,
  );
});
