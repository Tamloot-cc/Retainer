import { type AnswerQuestionInput, answerQuestionSchema } from '@retainer/shared';
import type { WhatsAppReplyChoices } from '../db/schema.js';
import { jsonValue, type Tx } from '../db/tx.js';
import { liveJobMember } from '../job-runtime/authority.js';
import { lockPlanRouting, routeJobDelivery } from '../job-runtime/delivery.js';
import { isLiveJob, lockJob } from '../job-runtime/state.js';
import { type JobInput, liveJobStates } from '../job-runtime/types.js';
import type { ReceivedMessage } from '../whatsapp-channel/messages.js';
import { answerLocked } from './answer.js';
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
    const [last] = await tx<
      { key: string; reply_choices: WhatsAppReplyChoices | null }[]
    >`select key,reply_choices from whatsapp_number_messages
      where workspace_id=${ws} and chat_id=${chat} and direction='in'
        and sent_at>clock_timestamp()-interval '15 minutes' order by id desc limit 1`;
    const prior = last?.reply_choices;
    if (
      last?.key === message.sid &&
      !prior?.used &&
      prior?.member === teammate.id &&
      prior.plan === plan &&
      questions.map((q) => q.id).join() === prior.questions.join()
    )
      return choicePrompt(questions);
    return;
  }
  const [question] = questions;
  const id = target ?? question?.job_id;
  if (choices && !question) return 'The questions changed. Please send your message again.';
  if (!id) return false;
  if (questions.length > 1 || (choices && !selected)) {
    const ids = questions.map((q) => q.id);
    if (message.attachment || !body)
      return 'Please reply directly to the relevant WhatsApp message.';
    if (choices && ids.join() !== choices.questions.join())
      return 'The questions changed. Please send your message again.';
    if (questions.length > MAX_CHOICES)
      return 'Please reply directly to the relevant WhatsApp message or open the assignment in Retainer.';
    const offered: WhatsAppReplyChoices = {
      original: sid,
      member: teammate.id,
      plan,
      questions: ids,
    };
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
  )
    return;
  // Read again under the job's lock: a question may have been asked or answered meanwhile.
  const open = await tx<{ id: string; recipient_user_id: string | null }[]>`
    select id,recipient_user_id from job_questions
    where workspace_id=${ws} and job_id=${id} and closed_at is null for update`;
  if (open.some((row) => row.recipient_user_id !== teammate.id)) return;
  if (question && !open.some((row) => row.id === question.id)) return;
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
    });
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
      text: messageText({ text: body, attachment: message.attachment }),
      messageId: sid,
    }) as JobInput,
    jobIds: [id],
  });
}

/** Undefined when it quotes or picks something that is not this teammate's to answer here. */
async function readReply(
  tx: Tx,
  ws: string,
  { chat, plan, teammate }: Conversation,
  message: ReceivedMessage,
): Promise<Reply | string | undefined> {
  const said = { body: message.body.trim(), sid: message.sid };
  if (message.quotedSid !== undefined) {
    const [quoted, another] = await tx<{ id: string | null }[]>`select author->>'id' as id
      from whatsapp_number_messages where workspace_id=${ws} and chat_id=${chat}
        and direction='out' and author->>'type'='agent' and status='sent'
        and provider_message_id=${message.quotedSid} limit 2`;
    if (quoted?.id && !another) return { ...said, target: quoted.id };
    // TwiML prompts have no stored outbound SID. Never let an unknown quote select work.
    if (message.quotedSid && /^\d+$/.test(said.body))
      return 'Please send your message again without quoting. Then type the number without quoting the list.';
    return;
  }
  if (!/^\d+$/.test(said.body) || message.attachment) return said;
  // Only the immediately preceding inbound row can offer choices. A pick leaves
  // one used marker: reject a second pick once, then accept ordinary numbers again.
  const [prior] = await tx<
    { reply_choices: WhatsAppReplyChoices | null; fresh: boolean; at: string }[]
  >`
    select reply_choices,created_at::text as at,created_at>clock_timestamp()-interval '15 minutes' as fresh
    from whatsapp_number_messages where workspace_id=${ws} and chat_id=${chat}
      and key<>${said.sid} and direction='in' order by id desc limit 1`;
  const choices = prior?.reply_choices;
  if (!prior || !choices) return said;
  if (choices.member !== teammate.id || choices.plan !== plan) return;
  // New work cannot change the meaning of a pending list. Only an explicit
  // question asked since a pick or expiry can make a number unambiguous again.
  if (choices.used || !prior.fresh) {
    const [asked] =
      await tx`select 1 from job_questions q join jobs j on j.workspace_id=q.workspace_id and j.id=q.job_id
      where q.workspace_id=${ws} and j.plan_id=${plan} and q.recipient_user_id=${teammate.id}
        and j.plan_kind='agent' and j.test is null and j.state in ${tx(liveJobStates)}
        and q.created_at>${prior.at}::timestamptz and q.closed_at is null limit 1`;
    if (asked) return said;
    return 'That list has expired. Please send your message again.';
  }
  await tx`update whatsapp_number_messages set reply_choices=${tx.json({ ...choices, used: true })}
    where workspace_id=${ws} and chat_id=${chat} and key=${said.sid}`;
  const [original] = await tx<{ text: string | null }[]>`select text from whatsapp_number_messages
    where workspace_id=${ws} and chat_id=${chat} and key=${choices.original} and direction='in'`;
  if (!original?.text) return;
  return {
    body: original.text,
    sid: choices.original,
    choices,
    selected: choices.questions[Number(said.body) - 1],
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
  const offered = options?.includes(body);
  if (!offered && (options?.length || GUIDANCE.some((pattern) => pattern.test(body)))) return;
  return answerQuestionSchema.safeParse(offered ? { option: body } : { text: body }).data;
}
