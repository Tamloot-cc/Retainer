import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { renderLocalized as render } from '../test-render.js';
import { WhatsAppText, whatsAppPlain } from './whatsapp-text.js';

describe('WhatsApp formatting', () => {
  it('shows bold, italic, strikethrough and code, also inside each other', () => {
    const { container } = render(
      <WhatsAppText>{'*Sunday _at_ 16:30*, not ~Monday~ `A1`'}</WhatsAppText>,
    );
    expect(container.querySelector('strong')?.textContent).toBe('Sunday at 16:30');
    expect(container.querySelector('strong em')?.textContent).toBe('at');
    expect(container.querySelector('s')?.textContent).toBe('Monday');
    expect(container.querySelector('code')?.textContent).toBe('A1');
    expect(container.textContent).toBe('Sunday at 16:30, not Monday A1');
  });

  it.each(['2*3*4', 'a_file_name', 'a * not bold * b', '*open', 'https://x.example/a_b_c'])(
    'leaves %s as written',
    (text) => {
      const { container } = render(<WhatsAppText>{text}</WhatsAppText>);
      expect(container.querySelector('strong, em, s')).toBeNull();
      expect(container.textContent).toBe(text);
    },
  );

  it('shows lists, quotes and code blocks, and keeps empty lines', () => {
    const { container } = render(
      <WhatsAppText>{'Bring:\n- cream\n2. card\n\n> quoted\n```\na  *b*\n```\ndone'}</WhatsAppText>,
    );
    expect(screen.getByText('cream').previousSibling?.textContent).toBe('•');
    expect(screen.getByText('card').previousSibling?.textContent).toBe('2.');
    expect(container.querySelector('pre')?.textContent).toBe('a  *b*');
    expect(container.querySelectorAll('p')).toHaveLength(6);
  });

  it('never turns what people write into markup', () => {
    const { container } = render(<WhatsAppText>{'<img src=x onerror=alert(1)>'}</WhatsAppText>);
    expect(container.querySelector('img')).toBeNull();
  });

  it('reads each message in its own direction', () => {
    const { container } = render(<WhatsAppText>{'*Dana*, אפשר להזיז את התור?'}</WhatsAppText>);
    expect(container.firstElementChild?.getAttribute('dir')).toBe('rtl');
  });

  it('gives a row the words on one line', () => {
    expect(whatsAppPlain('*Hi*\n- one\n> two\n```three```')).toBe('Hi one two three');
  });
});
