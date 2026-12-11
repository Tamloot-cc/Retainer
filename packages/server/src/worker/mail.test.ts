import { expect, it } from 'vitest';
import { formatMail } from './mail.js';

it('renders one recipient, plain text and escaped HTML for a CLI notice', () => {
  const mail = {
    recipient: 'dana@example.test',
    subject: 'Approval in Sales',
    body: 'Dana <Sales>\nCheck Q4 & Q1',
    link: 'https://retainer.test/app/action',
    accountLink: 'https://retainer.test/app/account',
  };
  const formatted = formatMail(mail);
  expect(formatted.to.address).toBe(mail.recipient);
  expect(formatted.text).toContain(mail.body);
  expect(formatted.html).toContain('Dana &lt;Sales&gt;<br>Check Q4 &amp; Q1');
  expect(formatted.html).toContain(`href="${mail.link}"`);
});
