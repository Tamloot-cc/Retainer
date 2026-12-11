import type { Tx } from './tx.js';

export type Mail = {
  recipient: string;
  subject: string;
  body: string;
  link: string;
  accountLink?: string;
};

/** Queues messages in the caller's transaction, in one insert. */
export async function enqueueMail(tx: Tx, mail: Mail | Mail[]) {
  const rows = (Array.isArray(mail) ? mail : [mail]).map((message) => ({
    recipient: message.recipient,
    subject: message.subject,
    body: message.body,
    link: message.link,
    account_link: message.accountLink ?? null,
  }));
  if (rows.length) await tx`insert into cli_mail ${tx(rows)}`;
}
