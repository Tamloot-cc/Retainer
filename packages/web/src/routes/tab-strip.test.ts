import { expect, it } from 'vitest';
import { orderedTabs } from './tab-strip.js';

it('reconciles personal tab order with added, hidden and removed views', () => {
  const tabs = [{ id: '' }, { id: 'calendar' }, { id: 'new' }];
  expect(orderedTabs(tabs, ['calendar', 'gone', 'calendar', null, ''])).toEqual([
    tabs[1],
    tabs[0],
    tabs[2],
  ]);
  expect(orderedTabs(tabs, {})).toEqual(tabs);
});
