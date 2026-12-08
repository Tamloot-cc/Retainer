import { describe, expect, it } from 'vitest';
import { buildGmailMessage, gmailComposeSchema, gmailLink, replySubject } from './gmail-compose.js';

const read = (raw: string) => Buffer.from(raw, 'base64url').toString('utf8');

/** The parts of a multipart/alternative message, and what follows the last. */
function alternatives(raw: string) {
  const boundary = /multipart\/alternative; boundary="([^"]+)"/.exec(raw)?.[1];
  const [, plain = '', html = '', end] = raw.split(`--${boundary}`);
  return { plain, html, end };
}

/** The decoded text of one part. */
const text = (part: string) =>
  Buffer.from(part.split('\r\n\r\n')[1] ?? '', 'base64').toString('utf8');

describe('Gmail compose', () => {
  it('builds a plain-text message whose input cannot add headers', () => {
    const raw = read(
      buildGmailMessage({
        to: ['a@example.test', 'b@example.test'],
        cc: [],
        subject: 'Hi\r\nBcc: spy@example.test',
        body: 'Line one\nBcc: spy@example.test',
        inReplyTo: '<x@example.test>\r\nBcc: spy@example.test',
        references: '<w@example.test> not-an-id <x@example.test>',
      }),
    );
    const [head = '', body = ''] = raw.split('\r\n\r\n');
    expect(head.split('\r\n')).toEqual([
      'To: a@example.test, b@example.test',
      'Subject: Hi Bcc: spy@example.test',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
    ]);
    expect(Buffer.from(body, 'base64').toString('utf8')).toBe('Line one\r\nBcc: spy@example.test');
  });

  it('adds right-to-left HTML for Hebrew, and keeps the plain text', () => {
    const body = 'שלום <b>מעיין</b>,\n\n- יום ראשון, 10:00\nSee you & thanks\n03-6308888';
    const raw = read(buildGmailMessage({ to: ['a@example.test'], cc: [], subject: 'Hi', body }));
    const { plain, html, end } = alternatives(raw);
    expect(end).toBe('--\r\n');
    expect(plain).toContain('Content-Type: text/plain; charset=UTF-8');
    expect(text(plain)).toBe(body.replace(/\n/g, '\r\n'));
    expect(html).toContain('Content-Type: text/html; charset=UTF-8');
    expect(text(html)).toBe(
      '<div dir="rtl" style="white-space:pre-wrap">' +
        '<div dir="rtl">שלום &lt;b&gt;מעיין&lt;/b&gt;,</div>' +
        '<div dir="rtl"><br></div>' +
        '<div dir="rtl">- יום ראשון, 10:00</div>' +
        '<div dir="ltr">See you &amp; thanks</div>' +
        '<div dir="rtl">03-6308888</div></div>',
    );
  });

  it('keeps a line that starts with a left-to-right letter in plain text', () => {
    const raw = read(
      buildGmailMessage({ to: ['a@example.test'], cc: [], subject: 'Hi', body: 'Hi, שלום' }),
    );
    expect(raw).toContain('Content-Type: text/plain; charset=UTF-8');
    expect(raw).not.toContain('multipart/alternative');
  });

  it.each(['مرحبا', 'ـ البند الأول', 'ܫܠܡܐ', 'ސަލާމް'])(
    'recognizes right-to-left letters in %s after neutral characters',
    (word) => {
      const raw = read(
        buildGmailMessage({
          to: ['a@example.test'],
          cc: [],
          subject: 'Hi',
          body: `123\r\nHello\r\n(10) ${word}`,
        }),
      );
      expect(text(alternatives(raw).html)).toBe(
        '<div dir="ltr" style="white-space:pre-wrap">' +
          '<div dir="ltr">123</div><div dir="ltr">Hello</div>' +
          `<div dir="rtl">(10) ${word}</div></div>`,
      );
    },
  );

  it('threads a reply and keeps its references', () => {
    const head = read(
      buildGmailMessage({
        to: ['a@example.test'],
        cc: ['c@example.test'],
        subject: replySubject('Renewal'),
        body: 'Yes',
        inReplyTo: '<x@example.test>',
        references: '<w@example.test> <x@example.test>',
      }),
    ).split('\r\n\r\n')[0];
    expect(head).toContain('Cc: c@example.test');
    expect(head).toContain('Subject: Re: Renewal');
    expect(head).toContain('In-Reply-To: <x@example.test>');
    expect(head).toContain('References: <w@example.test> <x@example.test>');
    expect(replySubject('RE: Renewal')).toBe('RE: Renewal');
  });

  it('refuses a subject with a line break and links to the account', () => {
    expect(
      gmailComposeSchema.safeParse({
        action: 'send',
        to: [{ email: 'a@example.test' }],
        subject: 'a\nb',
        body: 'x',
      }).success,
    ).toBe(false);
    expect(gmailLink('me@example.test', 'sent', 'm1')).toBe(
      'https://mail.google.com/mail/?authuser=me%40example.test#all/m1',
    );
  });
});
