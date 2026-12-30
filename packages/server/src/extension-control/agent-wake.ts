import { invokeEvent, type LambdaEventInvoke, wakeFunction } from '../agent-sessions/dispatch.js';
import type { Config } from '../config.js';
import { setAgentWake } from '../job-runtime/wake.js';

/**
 * Hosted, whatever delivers an event invokes the agents function once it has
 * committed (agents-rebuild-step-3 §10.1). A wake that is lost costs time only:
 * the function's schedule finds the work.
 */
export function registerAgentWake(config: Config, invoke: LambdaEventInvoke = invokeEvent) {
  const target = config.RETAINER_AGENTS_FUNCTION;
  if (!config.RETAINER_AGENTS || !target) return;
  setAgentWake((workspaceId, assignmentId) =>
    wakeFunction(
      'an agent',
      target,
      assignmentId
        ? { task: 'run-assignment', workspaceId, assignmentId }
        : { task: 'run-workspace', workspaceId },
      invoke,
    ),
  );
}
