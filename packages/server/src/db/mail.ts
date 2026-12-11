import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';

export function requireMail(enabled: boolean | undefined) {
  if (!enabled)
    throw new AppError(409, 'email_not_configured', 'Outbound email is not configured.');
}

export type Mail = {
  recipient: string;
  subject: string;
  body: string;
  link: string;
  accountLink?: string;
};

export async function enqueueMail(tx: Tx, mail: Mail) {
  await tx`insert into cli_mail (recipient,subject,body,link,account_link)
    values (${mail.recipient},${mail.subject},${mail.body},${mail.link},${mail.accountLink ?? null})`;
}
