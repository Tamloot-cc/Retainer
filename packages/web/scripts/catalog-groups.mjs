import { globSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const webRoot = fileURLToPath(new URL('../', import.meta.url));

const owned = {
  shell: /^(main\.tsx$|accounts\/|auth\/|routes\/(?:[^/]+$|briefing\/))/,
  records: /^(fields\/|provenance\/|routes\/(records|schema|review)\/)/,
  views: /^routes\/(views|calendars|dashboards|pages)\//,
  workflows: /^routes\/(agents|automations|jobs|extensions|builds)\//,
  conversations: /^routes\/(agent|events|recordings|voice-agents|whatsapp)\//,
};

export const groups = [...Object.keys(owned), 'shared'];
export const productionFiles = () =>
  globSync('src/**/*.{ts,tsx}', {
    cwd: webRoot,
    exclude: [
      '**/*.test.*',
      '**/*.spec.*',
      '**/fixtures/**',
      '**/fixture.*',
      '**/generated/**',
      '**/*.generated.*',
      '**/*.d.ts',
      '**/test-*.ts',
      '**/test-*.tsx',
      'src/locales/**/messages.ts',
    ],
  }).sort();

export function groupFor(file) {
  const path = file.replace(/^src\//, '');
  return Object.entries(owned).find(([, pattern]) => pattern.test(path))?.[0] ?? 'shared';
}
