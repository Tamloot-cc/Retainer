import { type GmailRecipient, gmailComposeInputSchema, normalizeEmail } from '@retainer/shared';
import { z } from 'zod';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import type { StoredBindingPlan } from '../extension-runtime/bindings.js';
import { findLiveRecord } from '../records/read.js';
import type { CompiledSchema } from '../schema/compiled.js';
import { gmailConversationSchema } from './gmail.js';

export const gmailComposeSchema = gmailComposeInputSchema.extend({
  action: z.enum(['draft', 'send']),
});
export type GmailCompose = z.infer<typeof gmailComposeSchema>;
const emailAddress = z.email();

/** Each recipient's address: a Person's primary email or the address as given. */
export async function resolveGmailRecipients(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  plan: StoredBindingPlan | null,
  recipients: GmailRecipient[],
) {
  const bound = plan?.destinations.person;
  const addresses: string[] = [];
  for (const item of recipients) {
    if ('email' in item) {
      addresses.push(normalizeEmail(item.email));
      continue;
    }
    const record = await findLiveRecord(tx, workspaceId, schema, item.person);
    const object = schema.objectsById.get(record.object_type_id);
    // Only the approved People object: a mistaken Company ID must not send.
    if (
      !object ||
      !bound?.objects.some((id) => schema.objectsByUniversalId.get(id)?.id === object.id)
    )
      throw new AppError(422, 'not_a_person', 'a person recipient must be a Person record', {
        recordId: item.person,
      });
    // The approved Person email field first, then any unique email field.
    const fields =
      object?.activeFields
        .filter((field) => field.type === 'emails')
        .sort(
          (a, b) =>
            Number(b.universalId === bound?.fields.emails?.id) -
              Number(a.universalId === bound?.fields.emails?.id) ||
            Number(b.isUnique) - Number(a.isUnique),
        ) ?? [];
    const primary = fields
      .map((field) => (record.data[field.key] as { primary?: string } | undefined)?.primary)
      .find((value) => typeof value === 'string' && emailAddress.safeParse(value).success);
    if (!primary)
      throw new AppError(
        422,
        'person_without_email',
        'the recipient record needs a primary email address',
        { recordId: item.person },
      );
    addresses.push(normalizeEmail(primary));
  }
  return [...new Set(addresses)];
}

/**
 * The Gmail message to reply to: the newest message of the event's
 * Conversation that this mailbox holds. A thread imported only from another
 * member's mailbox cannot be replied to from this one.
 */
export async function gmailReplyTarget(
  tx: Tx,
  workspaceId: string,
  schema: CompiledSchema,
  plan: StoredBindingPlan | null,
  connectionId: string,
  eventId: string,
) {
  const { object } = gmailConversationSchema(schema, plan);
  const record = await findLiveRecord(tx, workspaceId, schema, eventId);
  if (record.object_type_id !== object.id)
    throw new AppError(422, 'not_an_email', 'replyTo must be an email event from Gmail');
  const [target] = await tx<{ provider_message_id: string; provider_thread_id: string }[]>`
    select d.provider_message_id,d.provider_thread_id from gmail_deliveries d
    join event_bodies b on b.event_id=d.message_id and b.workspace_id=d.workspace_id
    join records r on r.id=d.message_id and r.workspace_id=d.workspace_id and r.deleted_at is null
    where d.workspace_id=${workspaceId} and d.connection_id=${connectionId}
      and b.thread_id=(select thread_id from event_bodies where workspace_id=${workspaceId} and event_id=${record.id})
    order by b.occurred_at desc,b.event_id desc limit 1`;
  if (!target)
    throw new AppError(
      422,
      'gmail_thread_not_in_mailbox',
      'this conversation is not in your Gmail, so it cannot be replied to from there',
    );
  return { messageId: target.provider_message_id, threadId: target.provider_thread_id };
}

/** RFC 2047 for a header that is not plain ASCII. */
function headerText(value: string) {
  return /^[\x20-\x7e]*$/.test(value)
    ? value
    : `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

const messageId = /^<[^\s<>]{1,500}>$/;

/** The subject for a reply: the thread's, with one "Re:". */
export function replySubject(original: string) {
  const subject = original.replace(/[\r\n]+/g, ' ').trim();
  return /^re:/i.test(subject) ? subject : `Re: ${subject}`;
}

const rtlLetter =
  /[\p{Script_Extensions=Hebrew}\p{Script_Extensions=Arabic}\p{Script_Extensions=Syriac}\p{Script_Extensions=Thaana}]/u;

/** A line's direction, from its first letter; none without one, such as a phone number. */
function lineDirection(line: string) {
  const letter = /\p{L}/u.exec(line)?.[0];
  return letter && (rtlLetter.test(letter) ? 'rtl' : 'ltr');
}

/**
 * The body as HTML when any line reads right to left, such as Hebrew: plain
 * text cannot say so, and mail apps show it left-aligned. Each line takes its
 * own direction, and a line without letters the message's.
 */
function rtlHtml(body: string) {
  const lines = body.split(/\r?\n/);
  const directions = lines.map(lineDirection);
  if (!directions.includes('rtl')) return undefined;
  const messageDirection = directions.find((direction) => direction !== undefined);
  const escapeHtml = (line: string) =>
    line.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const html = lines.map((line, index) => {
    const direction = directions[index] ?? messageDirection;
    return `<div dir="${direction}">${escapeHtml(line) || '<br>'}</div>`;
  });
  return `<div dir="${messageDirection}" style="white-space:pre-wrap">${html.join('')}</div>`;
}

const base64Lines = (text: string) =>
  (
    Buffer.from(text, 'utf8')
      .toString('base64')
      .match(/.{1,76}/g) ?? []
  ).join('\r\n');

/** Headers and base64 content of one text part. */
const textPart = (type: 'plain' | 'html', text: string) => [
  `Content-Type: text/${type}; charset=UTF-8`,
  'Content-Transfer-Encoding: base64',
  '',
  base64Lines(text),
];

// Never inside a part: base64 has no hyphen.
const boundary = 'retainer-alternative';

/**
 * An RFC 5322 message, base64url-encoded as Gmail's `raw`: plain text, with an
 * HTML alternative for right-to-left text. Gmail fills in From and Message-ID.
 * Addresses are validated, the subject has no line breaks and reply IDs must
 * be well formed, so no input can add a header.
 */
export function buildGmailMessage(message: {
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  inReplyTo?: string;
  references?: string;
}) {
  const ids = [message.references, message.inReplyTo]
    .flatMap((value) => value?.split(/\s+/) ?? [])
    .filter((value) => messageId.test(value));
  const headers = [
    `To: ${message.to.join(', ')}`,
    ...(message.cc.length ? [`Cc: ${message.cc.join(', ')}`] : []),
    `Subject: ${headerText(message.subject.replace(/[\r\n]+/g, ' '))}`,
    ...(message.inReplyTo && messageId.test(message.inReplyTo)
      ? [`In-Reply-To: ${message.inReplyTo}`, `References: ${[...new Set(ids)].join(' ')}`]
      : []),
    'MIME-Version: 1.0',
  ];
  const plain = textPart('plain', message.body.replace(/\r?\n/g, '\r\n'));
  const html = rtlHtml(message.body);
  const content = html
    ? [
        `Content-Type: multipart/alternative; boundary="${boundary}"`,
        '',
        `--${boundary}`,
        ...plain,
        `--${boundary}`,
        ...textPart('html', html),
        `--${boundary}--`,
      ]
    : plain;
  return Buffer.from(`${[...headers, ...content].join('\r\n')}\r\n`, 'utf8').toString('base64url');
}

/** Opens the message in the connected account's Gmail. */
export function gmailLink(account: string | undefined, kind: 'draft' | 'sent', id: string) {
  const url = new URL('https://mail.google.com/mail/');
  if (account) url.searchParams.set('authuser', account);
  url.hash = kind === 'draft' ? `drafts?compose=${id}` : `all/${id}`;
  return url.toString();
}
