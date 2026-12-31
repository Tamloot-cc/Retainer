import { answerQuestionSchema } from '@retainer/shared';
import { jsonValue, type Tx } from '../db/tx.js';
import { liveJobMember } from '../job-runtime/authority.js';
import { lockPlanRouting, routeJobDelivery } from '../job-runtime/delivery.js';
import { isLiveJob, lockJob } from '../job-runtime/state.js';
import { type JobInput, liveJobStates } from '../job-runtime/types.js';
import type { ReceivedMessage } from '../whatsapp-channel/messages.js';
import { answerLocked } from './answer.js';
import { messageText } from './whatsapp.js';

type Choice = { original: string; member: string; plan: string; questions: string[] };
type Question = { id: string; job_id: string; question: string; options: string[] | null };

/** False means continue in the ordinary conversation. The chat lock serializes picks. */
export async function steer(
  tx: Tx,
  ws: string,
  chat: string,
  plan: string,
  teammate: { id: string; name: string },
  message: ReceivedMessage,
): Promise<string | false | undefined> {
  const member = await liveJobMember(tx, ws, teammate.id);
  if (!member || member.role === 'viewer') return;
  let target: string | undefined;
  let selected: string | undefined;
  let body = message.body.trim();
  let sid = message.sid;
  let pending: Choice | undefined;
  if (message.quotedSid !== undefined) {
    const matches = await tx<
      { id: string }[]
    >`select author->>'id' as id from whatsapp_number_messages
 where workspace_id=${ws} and chat_id=${chat} and direction='out' and author->>'type'='agent'
 and status='sent' and provider_message_id=${message.quotedSid} limit 2`;
    if (matches.length !== 1 || !matches[0]?.id) return;
    target = matches[0].id;
  } else if (/^\d+$/.test(body) && !message.attachment) {
    const [prior] = await tx<
      { reply_choices: Choice | null; text: string; key: string }[]
    >`select reply_choices,text,key from whatsapp_number_messages
 where workspace_id=${ws} and chat_id=${chat} and key<>${sid} and direction='in'
 and sent_at>clock_timestamp()-interval '15 minutes' order by id desc limit 1`;
    const choice = prior?.reply_choices;
    if (prior && choice) {
      if (choice.member !== teammate.id || choice.plan !== plan) return;
      pending = choice;
      selected = choice.questions[Number(body) - 1];
      const [original] = await tx<
        { text: string }[]
      >`select text from whatsapp_number_messages where workspace_id=${ws} and chat_id=${chat} and key=${choice.original} and direction='in'`;
      if (!original?.text) return;
      body = original.text;
      sid = choice.original;
    }
  }
  await lockPlanRouting(tx, ws, plan);
  const questions = await tx<
    Question[]
  >`select q.id,q.job_id,q.question,q.options from job_questions q join jobs j
 on j.workspace_id=q.workspace_id and j.id=q.job_id where j.workspace_id=${ws} and j.plan_id=${plan}
 and j.plan_kind='agent' and j.test is null and j.state in ${tx(liveJobStates)}
 and q.recipient_user_id=${teammate.id} and q.closed_at is null
 and (${target ?? null}::text is null or j.id::text=${target ?? null})
 and (${selected ?? null}::uuid is null or q.id=${selected ?? null})
 and not exists(select 1 from job_questions other where other.job_id=j.id and other.closed_at is null and other.recipient_user_id is distinct from ${teammate.id})
 order by q.created_at,q.id limit 11`;
  if (!target && !questions.length) return selected ? undefined : false;
  if (questions.length > 1 || (pending && !selected)) {
    if (message.attachment || !body)
      return 'Please reply directly to the relevant WhatsApp message.';
    if (pending && questions.map((q) => q.id).join() !== pending.questions.join())
      return 'The questions changed. Please send your message again.';
    if (questions.length > 10)
      return 'Please reply directly to the relevant WhatsApp message or open the assignment in Retainer.';
    const choices = {
      original: sid,
      member: teammate.id,
      plan,
      questions: questions.map((q) => q.id),
    };
    await tx`update whatsapp_number_messages set reply_choices=${tx.json(choices)} where workspace_id=${ws} and chat_id=${chat} and key=${message.sid}`;
    return [
      'Which question did you mean? Reply with its number.',
      ...questions.map(
        (q, i) => `${i + 1}. ${q.question.replace(/[^\p{L}\p{M}\p{N} .,?!-]/gu, ' ').slice(0, 60)}`,
      ),
    ].join('\n');
  }
  const [q] = questions;
  const id = target ?? q?.job_id;
  if (!id) return false;
  const job = await lockJob(tx, ws, id);
  if (
    !job ||
    job.plan_id !== plan ||
    job.plan_kind !== 'agent' ||
    job.test ||
    !isLiveJob(job.state)
  )
    return;
  const open =
    await tx`select id,recipient_user_id from job_questions where workspace_id=${ws} and job_id=${id} and closed_at is null for update`;
  if (open.some((row) => row.recipient_user_id !== teammate.id)) return;
  if (q && !open.some((row) => row.id === q.id)) return;
  const option = q?.options?.find((value) => value === body);
  const answer = answerQuestionSchema.safeParse(option ? { option } : { text: body });
  if (
    q &&
    open.length === 1 &&
    !message.attachment &&
    answer.success &&
    (option ||
      (!q.options?.length &&
        !/[?？]/u.test(body) &&
        !/^(maybe|not sure|i don.t know|let me|could we|what|how|why|when|do you|look into|try|remind|ask|tell|send|find|stop|hold|ignore|also|actually)\b/i.test(
          body,
        ) &&
        !/^(בבקשה|תבדוק|בדוק|רגע|חכה|אולי|מה|למה|איך|אפשר|לא בטוח|לא יודעת|לא יודע)(?:\s|$)/u.test(
          body,
        ) &&
        !/^(please|check|wait|hold on|can you|could you|let me check)\b/i.test(body)))
  ) {
    await answerLocked(
      tx,
      ws,
      job,
      q.id,
      answer.data,
      { userId: teammate.id },
      { type: 'user', ...teammate },
      { type: 'user', ...teammate },
      { channel: 'whatsapp', messageId: sid },
    );
    return;
  }
  const payload = jsonValue({
    channel: 'whatsapp',
    teammate,
    text: messageText({ text: body, attachment: message.attachment }),
    messageId: sid,
  }) as JobInput;
  await routeJobDelivery(tx, ws, {
    planId: plan,
    sourceKind: 'whatsapp_message',
    sourceScope: chat,
    sourceId: sid,
    kind: 'message',
    payload,
    jobIds: [id],
  });
}
