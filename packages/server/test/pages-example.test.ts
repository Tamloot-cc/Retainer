import { readFileSync } from 'node:fs';
import { EXAMPLE_PAGE_HTML } from '@retainer/shared';
import { expect, it } from 'vitest';
import { guideText } from '../src/mcp/guides.js';

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');

/** One working example everywhere (docs/specs/pages.md §1 and §8). */
it.each(['docs/specs/pages.md', 'docs/pages.md'])(
  '%s shows the example the clients teach',
  (doc) => {
    expect(read(doc)).toContain(`\`\`\`html\n${EXAMPLE_PAGE_HTML}\`\`\``);
  },
);

it('the agent guide carries it too', () => {
  expect(guideText('pages')).toContain(EXAMPLE_PAGE_HTML.trim());
});
