import { act, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { createUiI18n } from '../../locales/i18n.js';
import { renderLocalized } from '../../test-render.js';
import { useAutomationCopy } from '../automations/copy.js';
import { dateLabel } from '../calendars/calendar-model.js';
import { actionErrorText } from '../jobs/plain.js';
import { operatorLabel } from './list-state.js';

function AutomationHeading() {
  const copy = useAutomationCopy();
  return (
    <button type="button" aria-label={copy.search}>
      {copy.title}
    </button>
  );
}

describe('views and workflow localization', () => {
  it('uses the active language for the same mounted automation controls', () => {
    const { i18n } = renderLocalized(<AutomationHeading />);
    const control = screen.getByRole('button', { name: 'Search automations' });
    expect(control.textContent).toBe('Automations');
    act(() => i18n.activate('he'));
    expect(screen.getByRole('button', { name: 'חיפוש אוטומציות' })).toBe(control);
    expect(control.textContent).toBe('אוטומציות');
  });

  it('localizes display operators and structured workflow errors', () => {
    const en = createUiI18n('en');
    const he = createUiI18n('he');
    expect(operatorLabel('contains', en)).toBe('contains');
    expect(operatorLabel('contains', he)).toBe('מכיל');
    expect(actionErrorText('whatsapp_line_unavailable', he)).toBe('שולח WhatsApp אינו זמין');
    expect(actionErrorText('unknown_provider_code', he)).toBe('הפעולה נכשלה');
  });

  it('localizes named dates without changing the civil day', () => {
    const date = '2026-12-21';
    expect(dateLabel(date, { month: 'long' }, createUiI18n('en'))).toBe('December');
    expect(dateLabel(date, { month: 'long' }, createUiI18n('he'))).toMatch(/דצמבר/);
  });
});
