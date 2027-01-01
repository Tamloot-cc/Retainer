import { describe, expect, it } from 'vitest';
import { firstMatches } from './phone-matches.js';

const records = (object: string, count: number) =>
  Array.from({ length: count }, (_, n) => ({ id: `${object}-${n}`, object, label: null }));

describe('the first records of a number', () => {
  it('have some of every type, however many there are of one', () => {
    const first = firstMatches([...records('task', 500), ...records('person', 2)], 5);
    expect(first.map(({ id }) => id)).toEqual([
      'task-0',
      'person-0',
      'task-1',
      'person-1',
      'task-2',
    ]);
  });

  it('are all of them when they fit', () => {
    expect(firstMatches(records('person', 3), 5)).toHaveLength(3);
  });
});
