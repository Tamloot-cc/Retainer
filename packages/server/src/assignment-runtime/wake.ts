import { AsyncLocalStorage } from 'node:async_hooks';
import { onceCommitted } from '../db/tx.js';
import { log } from '../log.js';

/**
 * Takes up an agent's work as soon as it is committed (agents-rebuild-step-3
 * §10.1): one assignment, or whatever is due in a workspace. The entry point
 * registers how. A process that registers nothing leaves the work to the
 * worker's schedule, which is also what finds a wake that was lost.
 */
export type AgentWake = (workspaceId: string, assignmentId?: string) => Promise<void>;

let wake: AgentWake | undefined;
const muted = new AsyncLocalStorage<true>();

export function setAgentWake(next: AgentWake | undefined) {
  wake = next;
}

/** Whether a wake would reach anything, for a caller that first has to ask what to wake. */
export const wakesAgents = () => !!wake && !muted.getStore();

/** Wakes once the surrounding transaction commits, and never if it rolls back. */
export function wakeAgents(workspaceId: string, assignmentId?: string) {
  if (wakesAgents())
    onceCommitted(`agents:${workspaceId}:${assignmentId ?? ''}`, () =>
      wakeNow(workspaceId, assignmentId),
    );
}

/** Wakes for work that is committed already. A wake that fails costs only time. */
export async function wakeNow(workspaceId: string, assignmentId?: string) {
  await wake?.(workspaceId, assignmentId).catch((error: unknown) =>
    log.warn('Waking an agent failed; the next scheduled pass runs it.', { error: String(error) }),
  );
}

/** For a worker that goes on to start what it queues here itself. */
export const withoutWakes = <T>(work: () => Promise<T>): Promise<T> => muted.run(true, work);
