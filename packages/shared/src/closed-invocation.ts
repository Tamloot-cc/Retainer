import type { z } from 'zod';
import {
  AGENT_CODE_LIMITS,
  type AgentCheckInvocation,
  type AgentFunctionInvocation,
  agentCheckExecutionResultSchema,
  agentCheckInvocationSchema,
  agentFunctionInvocationSchema,
} from './agent-code.js';
import {
  JOB_CHECK_OUTPUT_BYTES,
  JOB_CHECK_SECONDS,
  JOB_RUNTIME_LIMITS,
  type JobCheckInvocation,
  type JobInvocation,
  jobCheckExecutionResultSchema,
  jobCheckInvocationSchema,
  jobInvocationSchema,
} from './job-runtime.js';

/** What the closed runner takes: code of a workspace, never of an extension release. */
export type ClosedInvocation =
  JobCheckInvocation | JobInvocation | AgentCheckInvocation | AgentFunctionInvocation;

type ClosedKind = {
  input: z.ZodType<ClosedInvocation>;
  maxSeconds: number;
  /** Whether it reaches the API, and nothing else. A check reaches nothing. */
  connected: boolean;
  /** A check answers with compiled code. Every other kind has the ordinary execution result. */
  result?: z.ZodType;
  outputBytes: number;
};
const RESULT_BYTES = 65_536;

/** The one list of closed kinds, for the launcher and for both drivers. */
export const CLOSED_INVOCATIONS: Record<ClosedInvocation['kind'], ClosedKind> = {
  job_check: {
    input: jobCheckInvocationSchema,
    maxSeconds: JOB_CHECK_SECONDS,
    connected: false,
    result: jobCheckExecutionResultSchema,
    outputBytes: JOB_CHECK_OUTPUT_BYTES,
  },
  job_plan: {
    input: jobInvocationSchema,
    maxSeconds: JOB_RUNTIME_LIMITS.maxRunSeconds,
    connected: true,
    outputBytes: RESULT_BYTES,
  },
  agent_check: {
    input: agentCheckInvocationSchema,
    maxSeconds: JOB_CHECK_SECONDS,
    connected: false,
    result: agentCheckExecutionResultSchema,
    outputBytes: JOB_CHECK_OUTPUT_BYTES,
  },
  agent_function: {
    input: agentFunctionInvocationSchema,
    maxSeconds: AGENT_CODE_LIMITS.runSeconds,
    connected: true,
    outputBytes: RESULT_BYTES,
  },
};

/** The closed kind an invocation names, or nothing for an extension's. */
export function closedKind(invocation: unknown): ClosedKind | undefined {
  const kind = (invocation as { kind?: unknown } | null)?.kind;
  return typeof kind === 'string' && Object.hasOwn(CLOSED_INVOCATIONS, kind)
    ? CLOSED_INVOCATIONS[kind as ClosedInvocation['kind']]
    : undefined;
}
