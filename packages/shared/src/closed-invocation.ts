import type { z } from 'zod';
import {
  AGENT_CODE_LIMITS,
  type AgentCheckInvocation,
  type AgentFunctionInvocation,
  agentCheckExecutionResultSchema,
  agentCheckInvocationSchema,
  agentFunctionInvocationSchema,
} from './agent-code.js';
import { AGENT_CHECK_OUTPUT_BYTES, AGENT_CHECK_SECONDS } from './job-runtime.js';

/** What the closed runner takes: code of a workspace, never of an extension release. */
export type ClosedInvocation = AgentCheckInvocation | AgentFunctionInvocation;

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
  agent_check: {
    input: agentCheckInvocationSchema,
    maxSeconds: AGENT_CHECK_SECONDS,
    connected: false,
    result: agentCheckExecutionResultSchema,
    outputBytes: AGENT_CHECK_OUTPUT_BYTES,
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
