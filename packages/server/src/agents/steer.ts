import { type AnswerQuestionInput, answerQuestionSchema } from '@retainer/shared';
import type { WhatsAppReplyChoices } from '../db/schema.js';
import { jsonValue, type Tx } from '../db/tx.js';
import { liveJobMember } from '../job-runtime/authority.js';
import { lockPlanRouting, routeJobDelivery } from '../job-runtime/delivery.js';
import { isLiveJob, lockJob } from '../job-runtime/state.js';
import { type JobInput, liveJobStates } from '../job-runtime/types.js';
import type { ReceivedMessage } from '../whatsapp-channel/messages.js';
import { answerLocked } from './answer.js';
import { Moved } from './triggers.js';
import { messageText } from './whatsapp.js';

type Question = { id: string; job_id: string; question: string; options: string[] | null };
type Conversation = {
  chat: string;
  plan: string;
  teammate: { id: string; name: string };
};
/** What was said, and what it says about where it belongs. */
type Reply = {
  /** For a picked number, the text and ID of the message the prompt was about. */
  body: string;
  sid: string;
  /** The assignment whose message was quoted. */
  target?: string;
  /** The prompt a number answers. */
  choices?: WhatsAppReplyChoices;
  /** The question that number stands for, unless it is out of range. */
  selected?: string | undefined;
};

/** More open questions than this are not listed. */
const MAX_CHOICES = 10;

/** Texts that ask, defer or instruct, so they guide the work without answering its question. */
const GUIDANCE = [
  /[?？]/u,
  /^(maybe|not sure|i don.t know|let me|could we|could you|can you|what|how|why|when|do you|look into|please|check|wait|hold|try|remind|ask|tell|send|find|stop|ignore|also|actually)\b/i,
  /^(בבקשה|תבדוק|בדוק|רגע|חכה|אולי|מה|למה|איך|אפשר|לא בטוח|לא יודעת|לא יודע)(?:\s|$)/u,
];

/** False means continue in the ordinary conversation. The chat lock serializes picks. */
export async function steer(
  tx: Tx,
  ws: string,
  chat: string,
  plan: string,
  teammate: { id: string; name: string },
  message: ReceivedMessage,
  targets: string[],
  replay: boolean,
): Promise<string | false | undefined> {
  const member = await liveJobMember(tx, ws, teammate.id);
  if (!member || member.role === 'viewer') return;
  const reply = replay
    ? ({ body: message.body, sid: message.sid } as Reply)
    : await readReply(tx, ws, { chat, plan, teammate }, message);
  if (typeof reply === 'string') return reply;
  if (!reply) return;
  const { body, sid, target, choices, selected } = reply;
  await lockPlanRouting(tx, ws, plan);
  const questions = await tx<Question[]>`select q.id,q.job_id,q.question,q.options
    from job_questions q join jobs j on j.workspace_id=q.workspace_id and j.id=q.job_id
    where j.workspace_id=${ws} and j.plan_id=${plan}
      and j.plan_kind='agent' and j.test is null and j.state in ${tx(liveJobStates)}
      and q.recipient_user_id=${teammate.id} and q.closed_at is null
      and (${target ?? null}::text is null or j.id::text=${target ?? null})
      and (${selected ?? null}::uuid is null or q.id=${selected ?? null})
      and not exists(select 1 from job_questions other where other.job_id=j.id
        and other.closed_at is null and other.recipient_user_id is distinct from ${teammate.id})
    order by q.created_at,q.id limit ${MAX_CHOICES + 1}`;
  // The same inbound SID may be retried after commit if Twilio lost our response.
  // Rebuild only the latest prompt, never route an earlier delivery again.
  if (replay) {
    const prior = await currentList(tx, ws, chat);
    const list = prior?.reply_choices;
    if (
      prior?.key === message.sid &&
      prior.fresh &&
      list?.state === 'open' &&
      list.member === teammate.id &&
      list.plan === plan &&
      questions.map((q) => q.id).join() === list.questions.join()
    )
      return choicePrompt(questions);
    return;
  }
  const [question] = questions;
  const id = target ?? question?.job_id;
  if (choices && !question) return 'The questions changed. Your message was not applied.';
  if (!id) return false;
  if (questions.length > 1 || (choices && !selected)) {
    const ids = questions.map((q) => q.id);
    if (message.attachment || !body)
      return 'Please reply directly to the relevant WhatsApp message.';
    if (choices && ids.join() !== choices.questions.join())
      return 'The questions changed. Your message was not applied.';
    if (questions.length > MAX_CHOICES)
      return 'Please reply directly to the relevant WhatsApp message or open the assignment in Retainer.';
    const offered: WhatsAppReplyChoices = {
      state: 'open',
      original: sid,
      member: teammate.id,
      plan,
      questions: ids,
    };
    await tx`update whatsapp_number_messages set reply_choices=null where workspace_id=${ws}
      and chat_id=${chat} and reply_choices is not null`;
    await tx`update whatsapp_number_messages set reply_choices=${tx.json(offered)}
      where workspace_id=${ws} and chat_id=${chat} and key=${message.sid}`;
    return choicePrompt(questions);
  }
  const job = await lockJob(tx, ws, id);
  if (
    !job ||
    job.plan_id !== plan ||
    job.plan_kind !== 'agent' ||
    job.test ||
    !isLiveJob(job.state)
  ) {
    if (!target) throw new Moved();
    return;
  }
  // Read again under the job's lock: a question may have been asked or answered meanwhile.
  const open = await tx<{ id: string; recipient_user_id: string | null }[]>`
    select id,recipient_user_id from job_questions
    where workspace_id=${ws} and job_id=${id} and closed_at is null for update`;
  if (open.some((row) => row.recipient_user_id !== teammate.id)) return;
  if (question && !open.some((row) => row.id === question.id)) throw new Moved();
  const answer =
    question && open.length === 1 && !message.attachment
      ? directAnswer(question.options, body)
      : undefined;
  if (question && answer) {
    const by = { type: 'user' as const, ...teammate };
    await answerLocked(tx, ws, job, {
      questionId: question.id,
      answer,
      userId: teammate.id,
      actor: by,
      by,
      source: { channel: 'whatsapp', messageId: sid },
      targets,
    });
    // Invalidate the pending answer, but retain its labels so a late pick
    // cannot be applied as numeric text to a different assignment.
    if (!choices)
      await tx`update whatsapp_number_messages set reply_choices=jsonb_set(reply_choices,'{state}','"used"'::jsonb)
      where workspace_id=${ws} and chat_id=${chat} and reply_choices->>'member'=${teammate.id}
        and reply_choices->>'plan'=${plan} and reply_choices->'questions' ? ${question.id}::text`;
    return;
  }
  await routeJobDelivery(tx, ws, {
    planId: plan,
    sourceKind: 'whatsapp_message',
    sourceScope: chat,
    sourceId: sid,
    kind: 'message',
    payload: jsonValue({
      channel: 'whatsapp',
      teammate,
      targets,
      text: messageText({ text: body, attachment: message.attachment }),
      messageId: sid,
    }) as JobInput,
    jobIds: [id],
  });
}

// One list under the chat lock. Its row is the text to deliver, independent of
// how many quoted replies, attachments or retries have arrived in the meantime.
async function currentList(tx: Tx, ws: string, chat: string) {
  const [list] = await tx<
    {
      key: string;
      text: string | null;
      reply_choices: WhatsAppReplyChoices;
      fresh: boolean;
      recent: boolean;
    }[]
  >`
   select m.key,original.text,m.reply_choices,original.created_at>clock_timestamp()-interval '15 minutes' as fresh, original.created_at>clock_timestamp()-interval '1 day' as recent
   from whatsapp_number_messages m join whatsapp_number_messages original
     on original.workspace_id=m.workspace_id and original.chat_id=m.chat_id
       and original.key=m.reply_choices->>'original' and original.direction='in'
    where m.workspace_id=${ws} and m.chat_id=${chat}
     and m.reply_choices is not null and m.direction='in' order by m.id desc limit 1`;
  return list;
}

const answerText = (text: string) =>
  /^answer\s+([0-9]+)[.)]?$/i.exec(text.trim())?.[1] ?? text.trim();

/** Undefined when it quotes or picks something that is not this teammate's to answer here. */
async function readReply(
  tx: Tx,
  ws: string,
  { chat, plan, teammate }: Conversation,
  message: ReceivedMessage,
): Promise<Reply | string | undefined> {
  const said = { body: message.body.trim(), sid: message.sid };
  if (/^#[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}(?![a-f0-9-])/i.test(said.body))
    return 'Please reply directly to the agent message for that assignment.';
  const pick = message.attachment ? undefined : /^#?([0-9]+)[.)]?$/.exec(said.body)?.[1];
  if (message.quotedSid !== undefined) {
    const [quoted, another] = await tx<{ id: string | null }[]>`select author->>'id' as id
      from whatsapp_number_messages where workspace_id=${ws} and chat_id=${chat}
        and direction='out' and author->>'type'='agent' and status='sent'
        and provider_message_id=${message.quotedSid} limit 2`;
    if (quoted?.id && !another) return { ...said, target: quoted.id };
  }
  if (!pick && !message.attachment && message.quotedSid === undefined) return said;
  const prior = await currentList(tx, ws, chat);
  const choices = prior?.reply_choices;
  const ordinary = message.quotedSid === undefined ? said : undefined;
  if (!prior || !choices || choices.member !== teammate.id || choices.plan !== plan)
    return ordinary;
  if (!prior.recent) return ordinary;
  const pending = prior.fresh && choices.state === 'open';
  if (message.quotedSid !== undefined || message.attachment) {
    if (!pending) return ordinary;
    return 'Please type just the number without quoting the list.';
  }
  const selected = choices.questions[Number(pick) - 1];
  // A second digit after refusal may itself be the answer to a numeric question.
  // Reserve the displayed numbers, and let the sender explicitly quote the question.
  if (choices.state === 'refused' && !selected) return said;
  await tx`update whatsapp_number_messages set reply_choices=${tx.json({ ...choices, state: pending ? 'used' : 'refused' })}
    where workspace_id=${ws} and chat_id=${chat} and key=${prior.key}`;
  if (!pending)
    return 'That list has expired. To answer with a number type Answer and the number, for example Answer 2. Otherwise resend the original answer in words.';
  if (!prior.text) return 'That message is no longer available.';
  return {
    body: prior.text,
    sid: choices.original,
    choices,
    selected,
  };
}

/** The excerpts keep no character that means something in TwiML. */
const choicePrompt = (questions: readonly Question[]) =>
  [
    'Which question did you mean? Reply with its number.',
    ...questions.map(
      ({ question }, i) =>
        `${i + 1}. ${question.replace(/[^\p{L}\p{M}\p{N} .,?!-]/gu, ' ').slice(0, 60)}`,
    ),
  ].join('\n');

/** An offered option word for word, or plain text for a question without options. */
function directAnswer(options: string[] | null, body: string): AnswerQuestionInput | undefined {
  if (!options?.includes(body)) body = answerText(body);
  const offered = options?.includes(body);
  if (!offered && (options?.length || GUIDANCE.some((pattern) => pattern.test(body)))) return;
  return answerQuestionSchema.safeParse(offered ? { option: body } : { text: body }).data;
}
