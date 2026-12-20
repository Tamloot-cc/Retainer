import { defineConfig } from '@lingui/cli';
import { formatter } from '@lingui/format-po';
import { groupFor, groups, productionFiles } from './scripts/catalog-groups.mjs';

const sources = productionFiles();
export default defineConfig({
  locales: ['en', 'he'],
  sourceLocale: 'en',
  format: formatter({ lineNumbers: false }),
  catalogs: groups.map((group) => ({
    path: `<rootDir>/src/locales/${group}/{locale}/messages`,
    include: sources.filter((file) => groupFor(file) === group).map((file) => `<rootDir>/${file}`),
  })),
});
