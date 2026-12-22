import { createTransport } from 'nodemailer';
import type { Config } from '../config.js';
import type { Sql } from '../db/client.js';
import type { Mail } from '../db/mail.js';
import { log } from '../log.js';
import { prepareAutomationAccessMail } from './automation-access-mail.js';
import { prepareAutomationLiveMail } from './automation-live-mail.js';
import { prepareNotices } from './notices.js';

type Settings = Pick<
  Config,
  'RETAINER_SMTP_URL' | 'RETAINER_MAIL_FROM' | 'RETAINER_PUBLIC_ORIGIN' | 'PORT'
>;

/** The scheduled run that sends queued CLI mail. On AWS, EventBridge invokes the control function with it. */
export const MAIL_TASK = 'deliver-cli-mail';

export type MailEvent = { task: typeof MAIL_TASK };

export const isMailEvent = (event: unknown): event is MailEvent =>
  typeof event === 'object' && event !== null && (event as { task?: unknown }).task === MAIL_TASK;

const MAIL_INTERVAL_MS = 5000;
const MAIL_RUN_MS = 20_000;

function escapeHtml(text: string) {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export async function sendMail(
  smtp: ReturnType<typeof createTransport>,
  from: string | undefined,
  mail: Mail,
) {
  await smtp.sendMail({ from, ...formatMail(mail) });
}

/** Sends due mail until `until` over one SMTP connection, closed when the run ends. */
export async function deliverMailBySmtp(sql: Sql, settings: Settings, until: number) {
  const smtp = createTransport({
    url: settings.RETAINER_SMTP_URL,
    pool: true,
    maxConnections: 1,
    connectionTimeout: 10_000,
    socketTimeout: 20_000,
    greetingTimeout: 10_000,
  });
  try {
    return await deliverMail(
      sql,
      (mail) => sendMail(smtp, settings.RETAINER_MAIL_FROM, mail),
      until,
      settings.RETAINER_PUBLIC_ORIGIN ?? `http://localhost:${settings.PORT}`,
    );
  } finally {
    smtp.close();
  }
}

/** Sends queued mail every five seconds, one run at a time. `sql` connects as the control role. */
export function startMailer(options: { sql: Sql; settings: Settings }): {
  stop: () => Promise<void>;
} {
  let running: Promise<unknown> | undefined;
  const tick = () => {
    running ??= deliverMailBySmtp(options.sql, options.settings, Date.now() + MAIL_RUN_MS)
      .catch(() => log.warn('CLI mail delivery failed; the message will be retried.'))
      .finally(() => {
        running = undefined;
      });
  };
  const timer = setInterval(tick, MAIL_INTERVAL_MS);
  tick();
  return {
    stop: async () => {
      clearInterval(timer);
      await running;
    },
  };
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
export async function deliverMail(
  sql: Sql,
  send: (mail: Mail) => Promise<void>,
  until: number,
  origin?: string,
) {
  if (origin) {
    const share = () => Date.now() + Math.max(0, (until - Date.now()) / 4);
    await prepareAutomationAccessMail(sql, origin, share());
    await prepareAutomationLiveMail(sql, origin, share());
  }
  await prepareNotices(sql, Date.now() + Math.max(0, (until - Date.now()) / 2));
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
