import { expect, it, vi } from 'vitest';
import { uiFormat, wordsLocale } from './format.js';

const instant = new Date('2026-12-20T18:30:00Z');
const date = { year: 'numeric', month: 'numeric', day: 'numeric', timeZone: 'UTC' } as const;
const time = { hour: 'numeric', minute: 'numeric', timeZone: 'UTC' } as const;
const month = { month: 'long', timeZone: 'UTC' } as const;

it.each([
  ['en', 'he-IL', 'en-IL', 0],
  ['he', 'en-GB', 'he-GB', 1],
  ['en', 'en-US', 'en-US', 0],
] as const)('uses %s words and %s regional preferences', (language, regional, words, week) => {
  const format = uiFormat(language, regional);
  expect(wordsLocale(language, regional)).toBe(words);
  expect(format.date(instant, date)).toBe(new Intl.DateTimeFormat(regional, date).format(instant));
  expect(format.time(instant, time)).toBe(new Intl.DateTimeFormat(regional, time).format(instant));
  expect(format.date(instant, month)).toBe(new Intl.DateTimeFormat(words, month).format(instant));
  expect(format.weekStartsOn()).toBe(week);
  expect(format.timestamp(instant, date, time)).toBe(
    `${format.date(instant, date)}, ${format.time(instant, time)}`,
  );
  expect(format.money(42, 'ILS')).toBe(
    new Intl.NumberFormat(regional, { style: 'currency', currency: 'ILS' }).format(42),
  );
});

it('keeps date-only values and scheduled instants stable across time zones', () => {
  const format = uiFormat('he', 'en-GB');
  const options = { year: 'numeric', month: 'numeric', day: 'numeric' } as const;
  expect(format.dateOnly('2026-12-20', { ...options, timeZone: 'America/Los_Angeles' })).toBe(
    '20/12/2026',
  );
  expect(format.dateOnly('2026-12-20', { ...options, timeZone: 'Asia/Jerusalem' })).toBe(
    '20/12/2026',
  );
  const saved = instant.toISOString();
  expect(format.time(instant, { ...time, timeZone: 'America/Los_Angeles' })).not.toBe(
    format.time(instant, { ...time, timeZone: 'Asia/Jerusalem' }),
  );
  expect(instant.toISOString()).toBe(saved);
});

it('uses the Intl default for numeric presentation even when the browser content language differs', () => {
  const defaultLocale = new Intl.DateTimeFormat().resolvedOptions().locale;
  const otherLanguage = defaultLocale === 'en-GB' ? 'en-US' : 'en-GB';
  vi.spyOn(navigator, 'language', 'get').mockReturnValue(otherLanguage);
  try {
    const format = uiFormat('he');
    expect(format.date(instant, date)).toBe(
      new Intl.DateTimeFormat(undefined, date).format(instant),
    );
    expect(format.time(instant, time)).toBe(
      new Intl.DateTimeFormat(undefined, time).format(instant),
    );
    expect(format.number(12345.67)).toBe(new Intl.NumberFormat().format(12345.67));
    expect(format.weekStartsOn()).toBe(otherLanguage === 'en-GB' ? 1 : 0);
  } finally {
    vi.restoreAllMocks();
  }
});
