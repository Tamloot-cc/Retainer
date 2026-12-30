import { checkAgentCode, executeAgentFunction } from '@retainer/runner/agent';
import type { CodeRunner } from '../../src/worker/agent-code.js';

const executable = {
  registrationId: '00000000-0000-4000-8000-000000000001',
  releaseDigest: 'a'.repeat(64),
  functionId: '00000000-0000-4000-8000-000000000002',
  driverTarget: 'test',
} as CodeRunner['executable'];

/** The runner in this process: the real compiler and the real sandbox. */
export const runnerFor = (apiOrigin: string): CodeRunner => ({
  executable,
  apiOrigin,
  invoke: async (_target, invocation, signal) =>
    invocation.kind === 'agent_check'
      ? {
          status: 'succeeded',
          output: (await checkAgentCode(invocation.code, invocation.types, signal)) as never,
        }
      : executeAgentFunction(invocation, signal),
});
