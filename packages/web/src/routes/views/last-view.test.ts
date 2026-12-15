import { expect, it } from 'vitest';
import { hasExplicitView } from './last-view.js';

it('only restores defaults on routes without explicit view settings', () => {
  expect(hasExplicitView({})).toBe(false);
  for (const search of [
    { layout: 'calendar' },
    { view: 'saved' },
    { draft: 'draft' },
    { build: 'build' },
    { filter: '{}' },
    { sort: '[]' },
  ]) {
    expect(hasExplicitView(search)).toBe(true);
  }
});
