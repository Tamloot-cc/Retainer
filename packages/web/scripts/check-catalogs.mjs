import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { formatter } from '@lingui/format-po';
import { groups, webRoot } from './catalog-groups.mjs';

export function checkDuplicates(locale, catalogs) {
  const seen = new Map();
  for (const { path, entries } of catalogs) {
    for (const [id, entry] of Object.entries(entries)) {
      if (entry.obsolete) continue;
      const previous = seen.get(id);
      if (previous && previous.entry.translation !== entry.translation) {
        throw new Error(
          `Conflicting translation (${locale}, ${id}, ${entry.message}):\n` +
            `${previous.path}: ${JSON.stringify(previous.entry.translation)}\n` +
            `${path}: ${JSON.stringify(entry.translation)}`,
        );
      }
      seen.set(id, { path, entry });
    }
  }
}

export async function checkCatalogs() {
  const po = formatter();
  for (const locale of ['en', 'he']) {
    const catalogs = await Promise.all(
      groups.map(async (group) => {
        const path = `src/locales/${group}/${locale}/messages.po`;
        const entries = await po.parse(readFileSync(resolve(webRoot, path), 'utf8'), {
          locale,
          sourceLocale: 'en',
          filename: path,
        });
        return { path, entries };
      }),
    );
    checkDuplicates(locale, catalogs);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await checkCatalogs();
