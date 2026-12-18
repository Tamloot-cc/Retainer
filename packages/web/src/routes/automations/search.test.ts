import { expect, it } from 'vitest';
import { validateAutomationsSearch } from './search.js';

it('opens Active by default and ignores removed setup links', () => {
  const setup = 'f558306b-0c41-45a5-a918-e3007240cf9d';
  expect(validateAutomationsSearch({ filter: 'all' })).toEqual({});
  expect(validateAutomationsSearch({ filter: 'setups', setup, q: '  מעקב Follow-up  ' })).toEqual({
    filter: 'attention',
    q: 'מעקב Follow-up',
  });
  expect(validateAutomationsSearch({ filter: 'archived', setup: 'invalid' })).toEqual({
    filter: 'archived',
  });
});
