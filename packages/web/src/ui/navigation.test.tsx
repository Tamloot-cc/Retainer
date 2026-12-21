import { act, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { UiLanguageContext } from '../locales/context.js';
import { renderLocalized } from '../test-render.js';
import { Tabs } from './index.js';

it('keeps the current tab visible after its reading direction changes', () => {
  const { i18n } = renderLocalized(
    <UiLanguageContext.Provider value={{ preview: true, locale: 'en', apply: () => {} }}>
      <Tabs
        items={[
          { value: 'activity', label: 'Activity' },
          { value: 'other', label: 'Other' },
        ]}
        value="other"
        onChange={vi.fn()}
      />
    </UiLanguageContext.Provider>,
  );
  const nav = screen.getByRole('navigation', { name: 'Sections' });
  const current = screen.getByRole('button', { name: 'Other' });
  vi.spyOn(nav, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ x: 100, width: 200 }));
  vi.spyOn(current, 'getBoundingClientRect').mockReturnValue(
    DOMRect.fromRect({ x: 20, width: 60 }),
  );
  act(() => i18n.activate('he'));
  expect(screen.getByRole('navigation', { name: 'סעיפים' })).toBe(nav);
  expect(nav.scrollLeft).toBe(-80);
  expect(current.getAttribute('aria-current')).toBe('page');
});
