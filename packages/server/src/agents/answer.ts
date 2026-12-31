import type { Actor, AnswerQuestionInput } from '@retainer/shared';
import { jsonValue, type Tx } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { requestHash } from '../idempotency.js';
import { findReceipt, routeJobDelivery } from '../job-runtime/delivery.js';
import { isLiveJob } from '../job-runtime/state.js';
import type { JobView } from '../job-runtime/types.js';

/** Both callers hold the member, configuration, routing and assignment locks. */
export async function answerLocked(
  tx: Tx,
  ws: string,
  job: JobView,
  {
    questionId,
    answer,
    userId,
    actor,
    by,
    source,
    targets,
    from,
  }: {
    questionId: string;
    answer: AnswerQuestionInput;
    /** The member who answers. */
    userId: string;
    /** Who the answer is recorded under. */
    actor: Actor;
    /** Who the assignment is told answered. */
    by: Actor;
    targets?: string[];
    from?: string;
    source?: { channel: 'whatsapp'; messageId: string };
  },
) {
  const [question] = await tx<
    {
      id: string;
      options: string[] | null;
      closed_at: Date | null;
      recipient_user_id: string | null;
    }[]
  >`select id,options,closed_at,recipient_user_id from job_questions
        where workspace_id=${ws} and job_id=${job.id} and id=${questionId} for update`;
  if (!question) throw notFound('question');
  // A question is answered by the member it was put to, as in Jobs.
  if (question.recipient_user_id && question.recipient_user_id !== userId)
    throw forbidden('This question was put to another member.');
  const payload = {
    questionId,
    answer: 'text' in answer ? answer.text : answer.option,
    by,
    ...source,
    ...(targets && { targets, from }),
  };
  const key = {
    planId: job.plan_id,
    sourceKind: 'answer' as const,
    sourceScope: job.id,
    sourceId: questionId,
  };
  if (question.closed_at || !isLiveJob(job.state)) {
    // The same answer again is the answer already given.
    const prior = await findReceipt(tx, ws, key, requestHash({ kind: 'answer', payload })).catch(
      (error: unknown) => {
        if (error instanceof AppError && error.code === 'idempotency_conflict') return undefined;
        throw error;
      },
    );
    if (prior) return { answered: true };
    throw new AppError(
      409,
      'question_closed',
      'This question already has an answer, or its assignment ended.',
    );
  }
  if ('option' in answer && !question.options?.includes(answer.option))
    throw new AppError(
      422,
      'invalid_input',
      'Choose one of the offered options, or answer with text.',
      {
        options: question.options ?? [],
      },
    );
  await tx`update job_questions set answer=${tx.json(jsonValue({ ...answer, ...source }))},
        answered_by=${tx.json(jsonValue(actor))},closed_at=clock_timestamp()
        where id=${question.id}`;
  await routeJobDelivery(tx, ws, { ...key, kind: 'answer', payload, jobIds: [job.id] });
  return { answered: true };
}
