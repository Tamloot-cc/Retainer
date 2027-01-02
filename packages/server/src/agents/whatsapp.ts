import {
  type AgentDefinition,
  type AgentStartedBy,
  type AgentWhatsAppTool,
  type WhatsAppTemplate,
  whatsappInfoInputSchema,
  whatsappSendInputSchema,
  whatsappTemplateSendInputSchema,
} from '@retainer/shared';
import { z } from 'zod';
import type { Tx } from '../db/tx.js';
import { jobClock } from '../job-runtime/state.js';
import type { Json } from '../job-runtime/types.js';
import { workspaceTemplates } from '../job-runtime/whatsapp.js';
import { matchPeople } from '../records/phone-matches.js';
import { getSchema } from '../schema/compiled.js';
import { renderWhatsAppTemplate } from '../voice-agent-runtime/whatsapp-provider.js';
import { type Address, addressOwner, refuseOwned, SendRefused } from './addresses.js';
import { startedBy } from './started-by.js';

/**
 * WhatsApp as an agent sees it (agents-rebuild-step-3 §5.5): its number, when
 * free text may be sent, the workspace's templates, and what a send will be.
 */

/** An hour less than WhatsApp's own window, so a text is not refused on its way. */
const FREE_TEXT_HOURS = 23;

export type AgentNumber = { id: string; number: string; whatsapp: boolean };

export const workspaceNumbers = (tx: Tx, workspaceId: string) =>
  tx<AgentNumber[]>`select id,number,whatsapp from customer_numbers
    where workspace_id=${workspaceId} and provider='twilio' and unassigned_at is null
    order by number`;

/** The workspace's numbers that have WhatsApp now. */
export const whatsappNumbers = async (tx: Tx, workspaceId: string): Promise<string[]> =>
  (await workspaceNumbers(tx, workspaceId)).flatMap(({ number, whatsapp }) =>
    whatsapp ? [number] : [],
  );

/** A number as it stands, or nothing once an operator took it away. */
export async function agentNumber(tx: Tx, workspaceId: string, id: string) {
  const [row] = await tx<AgentNumber[]>`select id,number,whatsapp from customer_numbers
    where workspace_id=${workspaceId} and id=${id} and provider='twilio' and unassigned_at is null`;
  return row;
}

/** The number an agent writes from, or the refusal that names it. Never another number. */
export async function sendingNumber(tx: Tx, workspaceId: string, definition: AgentDefinition) {
  const id = definition.channels.whatsapp?.numberId;
  if (!id) throw new SendRefused('invalid_input', 'This agent has no WhatsApp number.');
  const number = await agentNumber(tx, workspaceId, id);
  if (number?.whatsapp) return number;
  throw new SendRefused(
    'channel_unavailable',
    number
      ? `WhatsApp is turned off on ${number.number}.`
      : `The WhatsApp number of this agent (${id}) no longer belongs to the workspace.`,
    { numberId: id },
  );
}

export const freeTextUntil = (lastInboundAt: Date | null) =>
  lastInboundAt && new Date(lastInboundAt.getTime() + FREE_TEXT_HOURS * 3_600_000);

/**
 * Until when free text may be sent to a person, or null when they never wrote. For a test, the
 * message it was given counts as written.
 */
export async function textWindow(
  tx: Tx,
  workspaceId: string,
  number: string,
  person: string,
  jobId: string,
) {
  const [chat] = await tx<{ at: Date | null }[]>`select greatest(
      (select last_inbound_at from whatsapp_number_chats where workspace_id=${workspaceId}
        and number=${number} and contact=${person}),
      (select (test->>'wroteAt')::timestamptz from jobs where workspace_id=${workspaceId}
        and id=${jobId} and test->'addresses' @> ${tx.json([{ channel: 'whatsapp', number, person }])}))
    as at`;
  return freeTextUntil(chat?.at ?? null);
}

/** The same while it is open, and null once it is closed. */
export async function openWindow(
  tx: Tx,
  workspaceId: string,
  number: string,
  person: string,
  jobId: string,
) {
  const until = await textWindow(tx, workspaceId, number, person, jobId);
  return until && until > (await jobClock(tx)) ? until : null;
}

export async function templatesOf(tx: Tx, workspaceId: string): Promise<WhatsAppTemplate[]> {
  return (await workspaceTemplates(tx, workspaceId)).map(({ id, content }) => ({ id, ...content }));
}

/** Refuses free text outside the window, with what can be sent instead. */
export async function checkWindow(tx: Tx, workspaceId: string, until: Date | null) {
  if (until && until > (await jobClock(tx))) return;
  const templates = (await templatesOf(tx, workspaceId)).map(({ id, name, language }) => ({
    id,
    name,
    language,
  }));
  throw new SendRefused(
    'whatsapp_window_closed',
    `${until ? `Free text to this person closed at ${until.toISOString()}.` : 'This person never wrote to this number, so free text cannot be sent.'} ${templates.length ? 'Only a template can be sent.' : 'Only a template can be sent, and the workspace has none.'}`,
    { closedAt: until?.toISOString() ?? null, templates },
  );
}

/** Whom a message to a number reaches: the number, and every record that has it. */
export async function personTargets(tx: Tx, workspaceId: string, person: string) {
  const people = await matchPeople(tx, workspaceId, await getSchema(tx, workspaceId), [person]);
  const records = people.get(person) ?? [];
  return {
    records,
    targets: [`phone:${person}`, ...records.map(({ id }) => `record:${id}`)].sort(),
  };
}

/** What a send will be, fixed when it is decided and read again when it goes out. */
export const whatsappEnvelope = z.object({
  numberId: z.uuid(),
  from: z.string(),
  to: z.string(),
  text: z.string(),
  template: z
    .object({
      id: z.uuid(),
      sid: z.string(),
      variables: z.record(z.string(), z.string()),
      buttons: z.array(z.string()),
    })
    .optional(),
});
export type WhatsAppEnvelope = z.infer<typeof whatsappEnvelope>;

export const envelopeAddress = ({
  numberId,
  from,
  to,
}: Pick<WhatsAppEnvelope, 'numberId' | 'from' | 'to'>): Address => ({
  channel: 'whatsapp',
  numberId,
  number: from,
  person: to,
});

export const templateUnavailable = (why: 'missing' | 'changed' | 'not approved') =>
  new SendRefused(
    'whatsapp_template_unavailable',
    {
      missing: 'The workspace has no template with this ID.',
      changed: 'The template was changed at Twilio since it was registered here.',
      'not approved': 'Twilio does not list the template as approved now.',
    }[why],
    { reason: why },
  );

/** Resolves a send of the model. Throws `SendRefused` for one that cannot be made. */
export async function decideWhatsApp(
  tx: Tx,
  workspaceId: string,
  jobId: string,
  definition: AgentDefinition,
  tool: AgentWhatsAppTool,
  raw: unknown,
): Promise<{ input: Json; resolvedInput: WhatsAppEnvelope; targets: string[] }> {
  const parsed =
    tool === 'whatsapp_send'
      ? whatsappSendInputSchema.safeParse(raw)
      : whatsappTemplateSendInputSchema.safeParse(raw);
  if (!parsed.success) throw new SendRefused('invalid_input', z.prettifyError(parsed.error));
  const input = parsed.data;
  const number = await sendingNumber(tx, workspaceId, definition);
  const envelope = { numberId: number.id, from: number.number, to: input.to };
  await refuseOwned(tx, workspaceId, envelopeAddress(envelope), jobId);
  const { targets } = await personTargets(tx, workspaceId, input.to);
  if ('text' in input) {
    await checkWindow(
      tx,
      workspaceId,
      await textWindow(tx, workspaceId, number.number, input.to, jobId),
    );
    return { input: input as Json, resolvedInput: { ...envelope, text: input.text }, targets };
  }
  const [template] = await workspaceTemplates(tx, workspaceId, [input.templateId]);
  if (!template) throw templateUnavailable('missing');
  const text = renderWhatsAppTemplate(template.content, input.variables);
  if (text === null) {
    const { variables, name } = template.content;
    throw new SendRefused(
      'whatsapp_invalid_variables',
      variables.length
        ? `The template ${name} takes exactly these variables: ${variables.join(', ')}. One that ends a link may only hold letters, digits and . _ ~ - or percent codes.`
        : `The template ${name} takes no variables. Pass {}.`,
      { variables },
    );
  }
  return {
    input: input as Json,
    resolvedInput: {
      ...envelope,
      text,
      template: {
        id: template.id,
        sid: template.sid,
        variables: input.variables,
        buttons: template.content.buttons.map((button) => button.text),
      },
    },
    targets,
  };
}

/** `whatsapp_info`: every template in full, and how it stands with one person. */
export async function whatsappInfo(
  tx: Tx,
  workspaceId: string,
  jobId: string,
  definition: AgentDefinition,
  raw: unknown,
) {
  const { to } = whatsappInfoInputSchema.parse(raw ?? {});
  const number = await sendingNumber(tx, workspaceId, definition);
  const templates = await templatesOf(tx, workspaceId);
  if (!to) return { number: number.number, templates };
  const until = await openWindow(tx, workspaceId, number.number, to, jobId);
  const owner = await addressOwner(tx, workspaceId, {
    channel: 'whatsapp',
    numberId: number.id,
    person: to,
  });
  const [work] = owner
    ? await tx<{ about: string | null; startedBy: AgentStartedBy | null }[]>`
        select j.focus_record_id as about,${startedBy(tx)} as "startedBy"
        from jobs j where j.workspace_id=${workspaceId} and j.id=${owner.jobId}`
    : [];
  const { records } = await personTargets(tx, workspaceId, to);
  return {
    number: number.number,
    templates,
    chat: {
      to,
      records,
      freeTextUntil: until?.toISOString() ?? null,
      owner: owner
        ? {
            assignmentId: owner.jobId,
            agent: owner.agent,
            goal: owner.goal,
            about: work?.about ?? null,
            startedBy: work?.startedBy ?? null,
            you: owner.jobId === jobId,
          }
        : null,
    },
  };
}

export type ChatMessage = {
  /** Twilio's message ID, or the action that sent it. */
  key: string;
  at: Date;
  direction: 'in' | 'out';
  author: { id?: string; name?: string } | null;
  status: 'sent' | 'failed' | 'uncertain' | null;
  text: string;
};

const MEDIA: [prefix: string, name: string][] = [
  ['image/', 'photo'],
  ['audio/', 'voice message'],
  ['video/', 'video'],
];
/** What the model is shown of a file: its kind, with the caption that came with it. */
export function messageText(message: {
  text: string | null;
  attachment?: { type?: string | null | undefined } | null | undefined;
}) {
  const { text, attachment } = message;
  if (!attachment) return text ?? '';
  const type = attachment.type ?? '';
  const name = MEDIA.find(([prefix]) => type.startsWith(prefix))?.[1] ?? 'file';
  return [`[${name}]`, text].filter(Boolean).join(' ');
}

/** Every message of a chat, oldest first: compaction and history need the old ones too. */
export async function chatMessages(
  tx: Tx,
  workspaceId: string,
  chat: { number: string; person: string },
  before: Date | null | undefined,
): Promise<ChatMessage[]> {
  const rows = await tx<
    (Omit<ChatMessage, 'text'> & { kind: string; text: string | null; media: string | null })[]
  >`select m.key,m.sent_at as at,m.direction,m.author,m.status,m.kind,m.text,m.media_type as media
    from whatsapp_number_messages m join whatsapp_number_chats c
      on c.workspace_id=m.workspace_id and c.id=m.chat_id
    where c.workspace_id=${workspaceId} and c.number=${chat.number} and c.contact=${chat.person}
      and (${before ?? null}::timestamptz is null
        or date_trunc('milliseconds',m.sent_at)<=${before ?? null})
    order by m.sent_at,m.id`;
  return rows.map(({ kind, media, text, ...row }) => ({
    ...row,
    text: messageText({ text, attachment: kind === 'attachment' ? { type: media } : null }),
  }));
}
