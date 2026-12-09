import { executionResultSchema, type Invocation } from '@retainer/extension';
import {
  JOB_CHECK_OUTPUT_BYTES,
  type JobCheckInvocation,
  type JobInvocation,
  jobCheckExecutionResultSchema,
  type RoutineInvocation,
} from '@retainer/shared';
import type { Executable, ExecutionDriver } from './extensions.js';

/** Talks only to a trusted configured launcher; target selection stays outside invocation JSON. */
export class LauncherDriver implements ExecutionDriver {
  private readonly origin: string;
  constructor(
    origin: string,
    private readonly token: string,
  ) {
    const url = new URL(origin);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      token.length < 32
    )
      throw new Error('invalid launcher configuration');
    this.origin = url.origin;
  }
  /** An extension run, or a routine run of the routine runner bundle (routines spec §3.3). */
  async invoke(
    executable: Executable,
    invocation: Invocation | RoutineInvocation | JobInvocation | JobCheckInvocation,
    signal: AbortSignal,
  ) {
    const response = await fetch(`${this.origin}/run`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ bundleId: executable.driverTarget, invocation }),
      signal,
      redirect: 'error',
    });
    if (!response.ok) throw new Error('launcher unavailable');
    if (!response.body) throw new Error('launcher returned no result');
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    const checking = 'kind' in invocation && invocation.kind === 'job_check';
    const outputLimit = checking ? JOB_CHECK_OUTPUT_BYTES : 65536;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > outputLimit) throw new Error('launcher result exceeds the allowed size');
      chunks.push(chunk);
    }
    try {
      const result: unknown = JSON.parse(Buffer.concat(chunks).toString());
      return checking
        ? jobCheckExecutionResultSchema.parse(result)
        : executionResultSchema.parse(result);
    } catch {
      throw new Error('invalid launcher result');
    }
  }
}
