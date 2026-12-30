import { readFile } from 'node:fs/promises';
import {
  decodeInvocation,
  decodeVerification,
  type ExecutionResult,
  type VerificationResult,
} from '@retainer/extension';
import {
  AGENT_CODE_LIMITS,
  agentCheckInvocationSchema,
  agentFunctionInvocationSchema,
  JOB_CHECK_SECONDS,
  JOB_RUNTIME_LIMITS,
  jobCheckInvocationSchema,
  jobInvocationSchema,
} from '@retainer/shared';
import { checkAgentCode, executeAgentFunction } from './agent.js';
import { checkJobPlan, executeJobPlan } from './job.js';
import { previewJobPlan } from './job-preview.js';
import { settle } from './outcome.js';
import { execute } from './registry.js';
import { verifyWebhook } from './webhooks.js';

export type RunnerMode = 'job' | 'verify' | 'both';
export type HealthResult = {
  protocolVersion: 1;
  runtimeVersion: 'node24';
  releaseDigest: string;
  mode: RunnerMode;
};

async function bundledRelease(): Promise<string | undefined> {
  if (process.env.RETAINER_BUNDLED_RELEASE_DIGEST)
    return process.env.RETAINER_BUNDLED_RELEASE_DIGEST;
  try {
    const release: unknown = JSON.parse(
      await readFile(new URL('../release.json', import.meta.url), 'utf8'),
    );
    const digest = (release as { releaseDigest?: unknown })?.releaseDigest;
    return typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest) ? digest : undefined;
  } catch {
    return undefined;
  }
}

/** All credentials, clients, timers and abort state belong to this invocation only. */
export async function handle(
  text: string,
  mode: RunnerMode,
): Promise<ExecutionResult | VerificationResult | HealthResult> {
  try {
    if (process.versions.node.split('.')[0] !== '24')
      return { status: 'failed', code: 'incompatible_runtime' };
    const bytes = Buffer.byteLength(text);
    if (bytes > JOB_RUNTIME_LIMITS.requestBytes)
      return { status: 'failed', code: 'invalid_invocation' };
    const event: unknown = JSON.parse(text);
    const kind = (event as { kind?: string })?.kind;
    // These carry source or compiled code.
    const carriesCode = ['job_check', 'job_plan', 'agent_check', 'agent_function'].includes(
      kind ?? '',
    );
    if (!carriesCode && bytes > 524288) return { status: 'failed', code: 'invalid_invocation' };
    const releaseDigest = await bundledRelease();
    if (kind === 'health') {
      if (!releaseDigest) return { status: 'failed', code: 'incompatible_runtime' };
      return { protocolVersion: 1, runtimeVersion: 'node24', releaseDigest, mode };
    }
    if (kind === 'job_check') {
      if (mode === 'verify') return { status: 'failed', code: 'invalid_invocation' };
      const check = jobCheckInvocationSchema.parse(event);
      if (!releaseDigest || check.releaseDigest !== releaseDigest)
        return { status: 'failed', code: 'incompatible_runtime' };
      const remaining = Date.parse(check.deadline) - Date.now();
      if (remaining <= 0 || remaining > JOB_CHECK_SECONDS * 1000)
        return { status: 'failed', code: 'invalid_deadline' };
      const signal = AbortSignal.timeout(remaining);
      const result = await checkJobPlan(check.source, check.description, signal);
      if (check.preview && result.artifact) {
        const preview = await previewJobPlan(result.artifact, check.preview, signal);
        return { status: 'succeeded', output: { problems: [], preview } };
      }
      return {
        status: 'succeeded',
        output: { ...result, problems: result.problems.slice(0, 100) },
      };
    }
    if (kind === 'job_plan') {
      if (mode === 'verify') return { status: 'failed', code: 'invalid_invocation' };
      const job = jobInvocationSchema.parse(event);
      if (!releaseDigest || job.releaseDigest !== releaseDigest)
        return { status: 'failed', code: 'incompatible_runtime' };
      const remaining = Date.parse(job.deadline) - Date.now();
      if (remaining <= 0 || remaining > JOB_RUNTIME_LIMITS.maxRunSeconds * 1000)
        return { status: 'failed', code: 'invalid_deadline' };
      return await executeJobPlan(job, AbortSignal.timeout(remaining));
    }
    if (kind === 'agent_check' || kind === 'agent_function') {
      if (mode === 'verify') return { status: 'failed', code: 'invalid_invocation' };
      const agent =
        kind === 'agent_check'
          ? agentCheckInvocationSchema.parse(event)
          : agentFunctionInvocationSchema.parse(event);
      if (!releaseDigest || agent.releaseDigest !== releaseDigest)
        return { status: 'failed', code: 'incompatible_runtime' };
      const seconds =
        agent.kind === 'agent_check' ? JOB_CHECK_SECONDS : AGENT_CODE_LIMITS.runSeconds;
      const remaining = Date.parse(agent.deadline) - Date.now();
      if (remaining <= 0 || remaining > seconds * 1000)
        return { status: 'failed', code: 'invalid_deadline' };
      const signal = AbortSignal.timeout(remaining);
      if (agent.kind === 'agent_function') return await executeAgentFunction(agent, signal);
      try {
        return {
          status: 'succeeded',
          output: await checkAgentCode(agent.code, agent.types, signal),
        };
      } catch {
        return {
          status: 'failed',
          code: signal.aborted ? 'execution_timeout' : 'sandbox_unavailable',
        };
      }
    }
    const verifying = kind === 'webhook';
    if ((verifying && mode === 'job') || (!verifying && mode === 'verify'))
      return { status: 'failed', code: 'invalid_invocation' };
    const invocation = verifying ? decodeVerification(text) : decodeInvocation(text);
    if (!releaseDigest || invocation.releaseDigest !== releaseDigest)
      return { status: 'failed', code: 'incompatible_runtime' };
    const duration = new Date(invocation.deadline).getTime() - Date.now();
    if (duration <= 0 || duration > (verifying ? 5000 : 300000))
      return { status: 'failed', code: 'invalid_deadline' };
    const controller = new AbortController(),
      timer = setTimeout(() => controller.abort(), duration);
    try {
      if (!('kind' in invocation))
        return await settle(() => execute(invocation, controller.signal), controller.signal);
      try {
        return await verifyWebhook(invocation);
      } catch {
        // Not a verification result: the launcher reports the verifier as failed.
        return {
          status: 'retry',
          code: controller.signal.aborted ? 'execution_timeout' : 'handler_failed',
        };
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { status: 'failed', code: 'invalid_invocation' };
  }
}
