import { createTransport } from 'nodemailer';
import type { Config } from '../config.js';
import type { Sql } from '../db/client.js';
import type { Mail } from '../db/mail.js';

type Settings = Pick<Config, 'RETAINER_SMTP_URL' | 'RETAINER_MAIL_FROM'>;
function escapeHtml(text: string) {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export async function sendMail(settings: Settings, mail: Mail) {
  const smtp = createTransport({
    url: settings.RETAINER_SMTP_URL,
    connectionTimeout: 10_000,
    socketTimeout: 20_000,
    greetingTimeout: 10_000,
  });
  await smtp.sendMail({ from: settings.RETAINER_MAIL_FROM, ...formatMail(mail) });
}

export function formatMail(mail: Mail) {
  const account = mail.accountLink
    ? {
        text: `\n\nManage this CLI login: ${mail.accountLink}`,
        html: `<p><a href="${escapeHtml(mail.accountLink)}">Manage this CLI login</a></p>`,
      }
    : { text: '', html: '' };
  return {
    to: { name: '', address: mail.recipient },
    subject: mail.subject,
    text: `${mail.body}\n\nOpen Retainer: ${mail.link}${account.text}`,
    html: `<p>${escapeHtml(mail.body).replaceAll('\n', '<br>')}</p><p><a href="${escapeHtml(mail.link)}" style="display:inline-block;padding:10px 16px;background:#243444;color:#fff;border-radius:4px;text-decoration:none">Open Retainer</a></p>${account.html}`,
  };
}

/** Claim one message at a time. A crashed worker leaves it due again after the lease. */
export async function deliverMail(sql: Sql, send: (mail: Mail) => Promise<void>, until: number) {
  let sent = 0;
  while (Date.now() < until) {
    const [mail] = await sql<
      (Mail & { id: string })[]
    >`update cli_mail set due_at=clock_timestamp()+interval '5 minutes'
      where id=(select id from cli_mail where due_at<=clock_timestamp() and sent_at is null
        order by due_at,id limit 1 for update skip locked)
      returning id,recipient,subject,body,link,account_link as "accountLink"`;
    if (!mail) break;
    await send(mail);
    await sql`update cli_mail set sent_at=clock_timestamp() where id=${mail.id}`;
    sent++;
  }
  return sent;
}
