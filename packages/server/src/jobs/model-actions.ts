import { setTimeout as delay } from 'node:timers/promises';
import {
  answerProblem,
  fitAnswer,
  JOB_RUNTIME_LIMITS,
  type JobEffectRequest,
  jobModelRequestSchema,
  providerSchema,
} from '@retainer/shared';
import { z } from 'zod';
import type { Sql } from '../db/client.js';
import { inWorkspace, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import type { RunTokens } from '../extension-runtime/tokens.js';
import { reserveJobAction, resolveJobAction, submitJobAction } from '../job-runtime/actions.js';
import { lockJobAdmission } from '../job-runtime/authority.js';
import type { JobAction, JobActionOutcome, JobLease } from '../job-runtime/types.js';

const operation = 'model.generate';
type ModelInput = z.infer<typeof jobModelRequestSchema>;

export async function reserveModelAction(tx: Tx, lease: JobLease, request: JobEffectRequest) {
  if (request.operation !== operation)
    throw new AppError(422, 'invalid_operation', 'unknown model operation');
  jobModelRequestSchema.parse(request.input);
  const action = await reserveJobAction(tx, lease, {
    intent: request.intent,
    operation: { kind: 'model', operation },
    input: request.input,
  });
  if (action.status !== 'pending' || action.dispatch_state !== 'reserved') return action;
  const [saved] = await tx<JobAction[]>`update job_actions
    set dispatch_run_id=${lease.runId},dispatch_fence=${lease.fence}::bigint
    where workspace_id=${lease.workspaceId} and id=${action.id} returning *`;
  if (!saved) throw new Error('reserved model action disappeared');
  return saved;
}

type ModelOptions = {
  sql: Sql;
  tokens: Pick<RunTokens, 'issueJobModel'>;
  /** Absent where this installation has no model proxy: then every request is refused. */
  origin?: URL | undefined;
  model: string;
  dailyLimit: number;
  transport?: typeof fetch;
  /**
   * For the code of an agent: what an answer cost. Its lost request is asked
   * again, so its result is never unknown.
   */
  price?: (usage: ModelUsage, model: string) => number;
};
type ModelUsage = z.infer<typeof modelUsage>;
type ModelRun = { lease: JobLease; attempt: number; effectsUntil: Date };

const failed = (errorCode: string): JobActionOutcome => ({ status: 'failed', errorCode });
const unknown = (): JobActionOutcome => ({ status: 'unknown', errorCode: 'model_result_unknown' });

const modelUsage = z.object({
  input_tokens: z.number().nonnegative().catch(0),
  output_tokens: z.number().nonnegative().catch(0),
  cache_read_input_tokens: z.number().nonnegative().nullish(),
  cache_creation_input_tokens: z.number().nonnegative().nullish(),
});
const modelAnswer = z.object({
  usage: modelUsage.optional(),
  stop_reason: z.string().nullable(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
});

async function callModel(
  options: ModelOptions & { origin: URL },
  token: string,
  input: ModelInput,
  signal: AbortSignal,
): Promise<JobActionOutcome> {
  try {
    const origin = options.origin.href.endsWith('/')
      ? options.origin.href
      : `${options.origin.href}/`;
    const response = await (options.transport ?? fetch)(new URL('v1/messages', origin), {
      method: 'POST',
      headers: {
        'x-api-key': token,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: options.model,
        max_tokens: JOB_RUNTIME_LIMITS.modelOutputTokens,
        // A plan sends the same instructions for every record it runs on.
        system: [{ type: 'text', text: input.instructions, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: JSON.stringify(input.input ?? null) }],
        output_config: {
          effort: 'low',
          format: { type: 'json_schema', schema: providerSchema(input.output) },
        },
      }),
      signal,
      redirect: 'error',
    });
    if (!response.ok) {
      await response.body?.cancel();
      return response.status >= 500 ? unknown() : failed('model_refused');
    }
    const answer = modelAnswer.safeParse(await response.json());
    if (!answer.success) return failed('model_output');
    const { usage } = answer.data;
    const cost = options.price && usage ? { modelUsd: options.price(usage, options.model) } : {};
    if (answer.data.stop_reason !== 'end_turn') return { ...failed('model_output'), ...cost };
    const text = answer.data.content
      .flatMap((block) => (block.type === 'text' ? [block.text ?? ''] : []))
      .join('');
    try {
      const output = fitAnswer(input.output, JSON.parse(text));
      const parsed = z.json().safeParse(output);
      if (!parsed.success || answerProblem(input.output, parsed.data))
        return { ...failed('model_output'), ...cost };
      return { status: 'done', result: parsed.data, ...cost };
    } catch {
      return { ...failed('model_output'), ...cost };
    }
  } catch {
    return unknown();
  }
}

/** The same bounded run that waits on the sandbox drives queued model actions. */
export function jobModelWorker(options: ModelOptions) {
  const { origin } = options;
  return async (run: ModelRun, signal: AbortSignal) => {
    const { lease, attempt, effectsUntil } = run;
    while (!signal.aborted) {
      const action = await inWorkspace(options.sql, lease.workspaceId, async (tx) => {
        const [candidate] = await tx<{ id: string }[]>`
          select id from job_actions where workspace_id=${lease.workspaceId} and job_id=${lease.jobId}
            and dispatch_run_id=${lease.runId} and dispatch_fence=${lease.fence}::bigint
            and kind='model' and status='pending' and dispatch_state='reserved'
          order by id limit 1`;
        if (!candidate) return null;
        // Refusing it below may tell the assignment, which takes its agent's routing first.
        await lockJobAdmission(tx, lease, { settleChild: true });
        const submitted = await submitJobAction(tx, lease, candidate.id);
        if (!submitted.dispatchGranted || !submitted.dispatch_nonce) return null;
        if (!origin) {
          await resolveJobAction(
            tx,
            lease.workspaceId,
            submitted.id,
            submitted.dispatch_nonce,
            failed('model_unavailable'),
          );
          return null;
        }
        const [used] = await tx<{ count: number }[]>`
          select count(*)::int as count from job_actions where workspace_id=${lease.workspaceId}
            and dispatch_run_id=${lease.runId} and kind='model' and dispatch_state='submitted'`;
        if ((used?.count ?? 0) > JOB_RUNTIME_LIMITS.modelCallsPerRun) {
          await resolveJobAction(
            tx,
            lease.workspaceId,
            submitted.id,
            submitted.dispatch_nonce,
            failed('model_budget_exhausted'),
          );
          return null;
        }
        const [quota] = await tx`
          insert into job_model_days(workspace_id,day,count)
          select ${lease.workspaceId},(clock_timestamp() at time zone 'UTC')::date,1
            where ${options.dailyLimit}>0
          on conflict(workspace_id,day) do update set count=job_model_days.count+1
            where job_model_days.count<${options.dailyLimit} returning count`;
        if (quota) return submitted;
        await resolveJobAction(
          tx,
          lease.workspaceId,
          submitted.id,
          submitted.dispatch_nonce,
          failed('model_budget_exhausted'),
        );
        return null;
      });
      const nonce = action?.dispatch_nonce;
      if (!action || !nonce) {
        await delay(250, undefined, { signal }).catch((error) => {
          if (!signal.aborted) throw error;
        });
        continue;
      }
      let token: string | undefined;
      try {
        token = await options.tokens.issueJobModel(
          {
            kind: 'job',
            workspaceId: lease.workspaceId,
            jobId: lease.jobId,
            runId: lease.runId,
            actionId: action.id,
            attempt,
            model: options.model,
            maxTokens: JOB_RUNTIME_LIMITS.modelOutputTokens,
          },
          effectsUntil,
        );
      } catch {
        // The provider was never contacted.
      }
      const input = jobModelRequestSchema.safeParse(action.resolved_input);
      const ask = async () =>
        origin && token && input.success && !signal.aborted
          ? callModel({ ...options, origin }, token, input.data, signal)
          : failed('model_unavailable');
      let outcome = await ask();
      if (options.price) {
        // Asking a model changes nothing, so the code of an agent may ask again.
        for (let again = 0; outcome.status === 'unknown' && again < 2; again++) {
          await delay(1000 * 2 ** again, undefined, { signal }).catch(() => {});
          outcome = await ask();
        }
        // The run ended meanwhile: its next attempt asks.
        if (signal.aborted && outcome.status !== 'done') return;
        if (outcome.status === 'unknown') outcome = failed('model_unavailable');
      }
      await inWorkspace(options.sql, lease.workspaceId, (tx) =>
        resolveJobAction(tx, lease.workspaceId, action.id, nonce, outcome),
      );
    }
  };
}
