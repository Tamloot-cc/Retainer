import { type RuntimeApi, RuntimeApiError } from './api-client.js';
import { errorFields, logEvent } from './logger.js';
import { runTurn, type TurnOutcome } from './turn.js';

export type RunTaskDeps = {
  api: RuntimeApi;
  mastraUrl: string;
  pollIntervalMs?: number;
  typingIntervalMs?: number;
};

/** Meta drops a typing indicator after 25 seconds, so it is asked for again before that. */
const TYPING_INTERVAL_MS = 20_000;

export type RunTaskInput = {
  sessionId: string;
  /** The delivery's job token (spec §9.3). */
  job: string;
  notAfter?: Date | undefined;
  build?: string | undefined;
};

/**
 * Claims a background turn and drains its stream so the usual saves and
 * close run to completion. Tasks use structured output and may repair it.
 * Channel turns use the stored message supplied by the claim. The API
 * refuses a repeated channel claim even if the earlier runtime stopped.
 */
export async function runTask(deps: RunTaskDeps, input: RunTaskInput): Promise<TurnOutcome | null> {
  let claim: Awaited<ReturnType<RuntimeApi['claim']>>;
  try {
    claim = await deps.api.claim(input.sessionId, {
      job: input.job,
      ...(input.notAfter ? { notAfter: input.notAfter.toISOString() } : {}),
      ...(input.build ? { build: input.build } : {}),
    });
  } catch (error) {
    logEvent(
      error instanceof RuntimeApiError && error.status < 500 ? 'info' : 'warn',
      'task_claim_failed',
      {
        sessionId: input.sessionId,
        ...errorFields(error),
      },
    );
    return null;
  }
  if (!claim.task && !claim.channel) throw new Error('the claim is not a background job');
  const running = await runTurn(
    {
      api: deps.api,
      mastraUrl: deps.mastraUrl,
      ...(deps.pollIntervalMs ? { pollIntervalMs: deps.pollIntervalMs } : {}),
    },
    {
      claim,
      text:
        claim.channel?.text ??
        (claim.session.firstTurn ? (claim.task?.firstMessage ?? null) : null),
      ...(claim.task
        ? { task: { outputSchema: claim.task.outputSchema, repaired: claim.task.repaired } }
        : {}),
    },
  );
  // Read to its end: the turn's saves and its close follow the stream.
  const reader = running.stream.getReader();
  const drain = async () => {
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
    return running.done;
  };
  if (!claim.channel) return drain();
  const { id } = claim.session;
  const showTyping = () => deps.api.typing(id, claim.turnToken).catch(() => {});
  let typing = showTyping();
  const timer = setInterval(() => {
    typing = showTyping();
  }, deps.typingIntervalMs ?? TYPING_INTERVAL_MS);
  const outcome = await drain().finally(() => clearInterval(timer));
  // A late typing request would show typing again after the answer.
  await typing;
  await deps.api.deliver(id, claim.turnToken).catch((error) => {
    logEvent('warn', 'whatsapp_deliver_failed', { sessionId: id, ...errorFields(error) });
  });
  return outcome;
}
