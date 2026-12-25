import { screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { renderLocalized as render } from '../test-render.js';
import { textDirection } from './direction.js';
import { Markdown } from './markdown.js';

it('renders a Markdown table with column headers inside a focusable scroll region', () => {
  render(
    <Markdown>
      {'| Company | Notes |\n| --- | --- |\n| ברוש | Demo record |\n\n- Follow up'}
    </Markdown>,
  );

  const region = screen.getByRole('region', { name: 'Markdown table' });
  expect(region.tabIndex).toBe(0);

  const table = within(region).getByRole('table');
  const header = within(table).getByRole('columnheader', { name: 'Company' });
  expect(header.getAttribute('scope')).toBe('col');
  // The table reads one way; a cell in the other direction keeps its place in the column.
  expect(table.dir).toBe('ltr');
  expect(within(table).getByText('ברוש').dir).toBe('rtl');
  expect(within(region).queryByRole('list')).toBeNull();
  expect(screen.getByRole('listitem').textContent).toBe('Follow up');
});

const show = (text: string) => render(<Markdown>{text}</Markdown>).container;

it('takes a text’s direction from most of its words', () => {
  expect(textDirection('WhatsApp מחובר לסוכן')).toBe('rtl');
  expect(textDirection('דנה asked for a quote')).toBe('ltr');
  expect(textDirection('https://example.com/a/long/path שלום')).toBe('rtl');
  expect(textDirection('12:30')).toBeUndefined();
  expect(textDirection('')).toBeUndefined();
  expect(textDirection('dana@example.com')).toBe('ltr');
  expect(textDirection('כתבו:https://example.com/x')).toBe('rtl');
  expect(textDirection('dana@example.com', 'rtl')).toBeUndefined();
});

it('reads a long pasted value without slowing down', () => {
  const start = performance.now();
  expect(textDirection('a'.repeat(200_000))).toBe('ltr');
  expect(textDirection(`שלום ${'@'.repeat(200_000)}`)).toBe('rtl');
  expect(performance.now() - start).toBeLessThan(1_000);
});

it('isolates addresses in a Hebrew answer', () => {
  const view = show('כתבו אל dana@example.com.\n\nhttps://example.com/a.');
  const [email, url] = view.querySelectorAll('a');
  expect(email?.dir).toBe('ltr');
  expect(url?.dir).toBe('ltr');
  // The paragraph around a lone address still follows the answer.
  expect(view.querySelectorAll('p')[1]?.dir).toBe('rtl');
});

it('lays out a Hebrew answer right to left, with its lists and tables', () => {
  const view = show(
    'WhatsApp Business API מחובר.\n\n- פריט ראשון\n- Second item.\n  - פנימי\n\n| שם | Email |\n| --- | --- |\n| דנה | Not known. |\n\nOnly English here.\n\n```\nשלום\n```\n\nלהריץ `npm test` עכשיו',
  );
  expect(view.firstElementChild?.getAttribute('dir')).toBe('rtl');
  const [first, english] = view.querySelectorAll('p');
  expect(first?.dir).toBe('rtl');
  expect(english?.dir).toBe('ltr');
  expect(view.querySelector('ul')?.dir).toBe('rtl');
  // An item keeps its marker on the list's side; only its words read their own way.
  const items = view.querySelectorAll('li');
  expect(items[1]?.hasAttribute('dir')).toBe(false);
  expect(items[1]?.querySelector('bdi')?.dir).toBe('ltr');
  expect(items[1]?.querySelector('ul')).not.toBeNull();
  expect(view.querySelector('table')?.dir).toBe('rtl');
  expect(view.querySelector('td bdi')?.textContent).toBe('Not known.');
  expect(view.querySelector('pre')?.dir).toBe('ltr');
  expect(view.querySelector('p code')?.getAttribute('dir')).toBe('ltr');
});

it('keeps an English answer left to right around a Hebrew name', () => {
  const view = show('דנה asked for a quote.\n\n- Call דנה');
  expect(view.querySelector('p')?.dir).toBe('ltr');
  expect(view.querySelector('ul')?.dir).toBe('ltr');
});
