import { describe, expect, it } from 'vitest';
import {
  buildGmailMessage,
  gmailComposeSchema,
  gmailLink,
  replySubject,
} from '../../src/sources/gmail-compose.js';

const read = (raw: string) => Buffer.from(raw, 'base64url').toString('utf8');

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
