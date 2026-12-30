import { type LambdaEventInvoke, wakeFunction } from '../agent-sessions/dispatch.js';

type ExecutorWakeOptions = { waitMs?: number; everyMs?: number; now?: () => number };
/**
 * A woken pass polls for extension jobs every second and stays up for 15 idle
 * seconds, so wakes this close together reach the same pass: skipping them
 * keeps a burst of presses from throttling the executor's few slots.
 */
const WAKE_EVERY_MS = 3000;

/**
 * Wakes the hosted executor after the API queues an extension job (Retainer#147).
 * Its pass runs on a one-minute schedule and goes idle after a few quiet
 * seconds, so without this a pressed button waited up to a minute.
 *
 * The invoke is asynchronous and carries the scheduled event: a pass already
 * running holds the leader lock and polls for extension jobs every second, so a
 * woken pass that finds it simply returns. The minute schedule stays the
 * fallback, so a failed wake only costs the old delay; it is logged, never
 * thrown, and the request waits on it at most two seconds.
 */
export function executorWake(
  functionName: string,
  invoke?: LambdaEventInvoke,
  { waitMs, everyMs = WAKE_EVERY_MS, now = Date.now }: ExecutorWakeOptions = {},
): () => Promise<void> {
  let last = Number.NEGATIVE_INFINITY;
  return async () => {
    if (now() - last < everyMs) return;
    last = now();
    await wakeFunction(
      'the extension executor',
      functionName,
      { task: 'execute-extension-jobs' },
      invoke,
      waitMs,
    );
  };
}
