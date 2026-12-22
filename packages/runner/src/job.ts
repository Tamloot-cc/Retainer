import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { type ExecutionResult, executionResultSchema } from '@retainer/extension';
import {
  JOB_RUNTIME_LIMITS,
  JOB_RUNTIME_PREFIX,
  JOB_SDK_VERSION,
  type JobActionResult,
  type JobInvocation,
  type JobRunnerArtifact,
  type JobRuntimeContext,
  type JobSdkProblem,
  jobActionResultSchema,
  jobEffectRequestSchema,
  jobEndingSchema,
  jobEndingValidationSchema,
  jobReadRequestSchema,
  jobReportSchema,
  jobRunnerArtifactSchema,
  jobRuntimeContextSchema,
} from '@retainer/shared';
import { z } from 'zod';
import { ApiError } from './api-error.js';
import { explicitAnyPositions } from './explicit-any.js';
import { JOB_SANDBOX_PRELUDE } from './job-sandbox.js';
import { type JobSdkDescription, jobSdkDeclarations } from './job-types.js';
import { memberFieldKeys, memberMePositions } from './member-me.js';
import { typeCheck } from './sandbox-compiler.js';
import { startSandbox } from './sandbox-process.js';

export type { JobSdkDescription } from './job-types.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
// Allow the IPC message envelope around a maximum-size runtime request.
const MAX_IPC_BYTES = JOB_RUNTIME_LIMITS.requestBytes + 4096;
const MAX_LOGS = 50;
const MAX_LOG_LENGTH = 500;

/** Compile the exact source and approved SDK declarations. A failed check yields no artifact. */
export async function checkJobPlan(
  source: string,
  description: JobSdkDescription,
  signal: AbortSignal,
): Promise<{ problems: JobSdkProblem[]; artifact?: JobRunnerArtifact }> {
  if (Buffer.byteLength(source) > JOB_RUNTIME_LIMITS.sourceBytes)
    return {
      problems: [
        { part: 'code', code: 'source_too_large', message: 'plan source exceeds 512 KiB' },
      ],
    };
  const types = jobSdkDeclarations(description);
  const checked = await typeCheck(types, source, true, signal, 'JobContext', 'Promise<JobReport>');
  const anyProblems: JobSdkProblem[] = explicitAnyPositions(source).map(({ line, column }) => ({
    part: 'code',
    at: `${line}:${column}`,
    code: 'explicit_any',
    message:
      'do not use the any type or name anything any (quote a key: { "any": 1 }; in a regex write /an[y]/): the SDK types let the check catch a misread result, such as a tool status that is never "ok"',
  }));
  const memberProblems: JobSdkProblem[] = memberMePositions(
    source,
    memberFieldKeys(description),
  ).map(({ line, column, field }) => ({
    part: 'code',
    at: `${line}:${column}`,
    code: 'no_person',
    message: `${field}: "me" needs a person asking, and a job has none; use a member's ID or email`,
  }));
  const ruleProblems = [...anyProblems, ...memberProblems];
  try {
    if (ruleProblems.length || checked.problems.length || !checked.js) {
      return {
        problems: [...ruleProblems, ...checked.problems].slice(0, 40).map((problem) => ({
          ...problem,
          message: problem.message.slice(0, 1_024),
        })),
      };
    }
    const artifact: JobRunnerArtifact = {
      sdkVersion: JOB_SDK_VERSION,
      sourceDigest: hash(source),
      sdkDigest: hash(types),
      compiledDigest: hash(checked.js),
      javascript: checked.js,
    };
    if (Buffer.byteLength(artifact.javascript) > JOB_RUNTIME_LIMITS.compiledBytes)
      return {
        problems: [
          { part: 'code', code: 'compiled_too_large', message: 'compiled plan exceeds 640 KiB' },
        ],
      };
    return { problems: [], artifact };
  } finally {
    await rm(checked.dir, { recursive: true, force: true });
  }
}

class JobRuntimeApi {
  private readonly origin: string;
  private readonly actionPollMaxMs: number;

  constructor(
    private readonly invocation: JobInvocation,
    private readonly signal: AbortSignal,
    private readonly transport: typeof fetch,
    available: number,
  ) {
    this.origin = new URL(invocation.apiOrigin).origin;
    this.actionPollMaxMs =
      available <= JOB_RUNTIME_LIMITS.shortRunWindowMs
        ? Math.min(250, Math.max(50, Math.floor(available / 20)))
        : 2_000;
  }

  async request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    const serialized = body === undefined ? undefined : JSON.stringify(body);
    if (serialized && Buffer.byteLength(serialized) > JOB_RUNTIME_LIMITS.requestBytes)
      throw new ApiError(413, 'quota_exceeded', 'job runtime request exceeds 2 MiB');
    const response = await this.transport(new URL(JOB_RUNTIME_PREFIX + path, this.origin), {
      method,
      headers: {
        authorization: `Bearer ${this.invocation.runToken}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(serialized === undefined ? {} : { body: serialized }),
      signal: this.signal,
      redirect: 'error',
    });
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_IPC_BYTES) throw new Error('runtime response is too large');
    const payload: unknown = text ? JSON.parse(text) : null;
    if (response.ok) return payload;
    const error = z
      .object({ error: z.object({ code: z.string(), message: z.string() }) })
      .safeParse(payload);
    throw new ApiError(
      response.status,
      error.success ? error.data.error.code : 'runtime_unavailable',
      error.success ? error.data.error.message : `the runtime answered ${response.status}`,
    );
  }

  async action(path: string, input?: unknown): Promise<JobActionResult> {
    let result = jobActionResultSchema.parse(await this.request('POST', path, input));
    const { actionId } = result;
    for (
      let wait = Math.min(250, this.actionPollMaxMs);
      result.status === 'pending';
      wait = Math.min(wait * 2, this.actionPollMaxMs)
    ) {
      await delay(wait, undefined, { signal: this.signal });
      result = jobActionResultSchema.parse(await this.request('GET', `effects/${actionId}`));
      if (result.actionId !== actionId) throw new Error('runtime returned a different action');
    }
    return result;
  }

  async context(): Promise<JobRuntimeContext> {
    const first = jobRuntimeContextSchema.parse(await this.request('GET', 'run?deliveryAfter=0'));
    const { nextDeliveryCursor, ...context } = first;
    for (let cursor = nextDeliveryCursor; cursor; ) {
      const page = jobRuntimeContextSchema.parse(
        await this.request('GET', `run?deliveryAfter=${cursor}`),
      );
      if (
        page.job.id !== context.job.id ||
        page.run.id !== context.run.id ||
        (page.nextDeliveryCursor && BigInt(page.nextDeliveryCursor) <= BigInt(cursor))
      )
        throw new Error('invalid job delivery page');
      context.deliveries.push(...page.deliveries);
      cursor = page.nextDeliveryCursor;
    }
    return context;
  }
}

const callId = z.number().int().positive();
const sandboxMessageSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('read'), id: callId, request: jobReadRequestSchema }),
  z.object({ kind: z.literal('effect'), id: callId, request: jobEffectRequestSchema }),
  z.object({ kind: z.literal('dispatch-retry'), id: callId, actionId: z.uuid() }),
  z.object({ kind: z.literal('validate-ending'), id: callId, ending: jobEndingSchema }),
  z.object({ kind: z.literal('log'), text: z.string() }),
  z.object({ kind: z.literal('done'), result: z.unknown() }),
  z.object({
    kind: z.literal('error'),
    code: z.unknown().optional(),
    message: z.string().optional(),
  }),
]);
type SandboxMessage = z.infer<typeof sandboxMessageSchema>;
type SandboxCall = Extract<SandboxMessage, { id: number }>;

type JobSandboxApi = Pick<JobRuntimeApi, 'request' | 'action'>;

async function answer(api: JobSandboxApi, call: SandboxCall) {
  switch (call.kind) {
    case 'read':
      return z.object({ result: z.json() }).parse(await api.request('POST', 'read', call.request))
        .result;
    case 'effect':
      return api.action('effects', call.request);
    case 'dispatch-retry':
      return api.action(`effects/${call.actionId}/dispatch-retry`, {});
    case 'validate-ending':
      return jobEndingValidationSchema.parse(
        await api.request('POST', 'validate-ending', { ending: call.ending }),
      );
  }
}

export async function runJobSandbox(
  dir: string,
  javascript: string,
  api: JobSandboxApi,
  context: JobRuntimeContext,
  signal: AbortSignal,
): Promise<ExecutionResult> {
  const child = await startSandbox(dir, javascript, JOB_SANDBOX_PRELUDE);
  let resolve!: (result: ExecutionResult) => void;
  const finishedResult = new Promise<ExecutionResult>((done) => {
    resolve = done;
  });
  const logs: string[] = [];
  let logBytes = 0;
  let terminalMessage = false;
  let finished = false;
  let buffer = '';
  let calls = 0;
  let pending = Promise.resolve();

  const end = (result: ExecutionResult) => {
    if (finished) return;
    finished = true;
    resolve(result);
  };
  const fail = (code: string, message?: string) =>
    end({ status: 'failed', code, ...(message ? { message: message.slice(0, 1000) } : {}) });
  const onAbort = () => fail('execution_timeout');
  const reply = (message: unknown) => {
    if (!finished && !child.stdin.destroyed) child.stdin.write(`${JSON.stringify(message)}\n`);
  };
  const handle = (message: SandboxMessage) => {
    if (finished || terminalMessage) return;
    if (message.kind === 'log') {
      const line = message.text.slice(0, MAX_LOG_LENGTH);
      logBytes += Buffer.byteLength(JSON.stringify(line)) + 1;
      if (logs.length < MAX_LOGS && logBytes <= 24_000) logs.push(line);
    } else if (message.kind === 'done' || message.kind === 'error') {
      terminalMessage = true;
      void pending.then(() => {
        if (message.kind === 'error') {
          const code = executionResultSchema.shape.code.safeParse(message.code);
          return fail(code.success && code.data ? code.data : 'job_code_error', message.message);
        }
        const report = jobReportSchema.safeParse(message.result);
        if (!report.success) return fail('invalid_job_report');
        if (Buffer.byteLength(JSON.stringify(report.data)) > JOB_RUNTIME_LIMITS.resultBytes)
          return fail('job_result_too_large');
        end({ status: 'succeeded', output: { report: report.data, logs } });
      });
    } else {
      if (++calls > JOB_RUNTIME_LIMITS.calls) return fail('job_call_limit');
      pending = pending.then(async () => {
        if (finished || signal.aborted) return;
        try {
          reply({ id: message.id, result: await answer(api, message) });
        } catch (error) {
          reply({
            id: message.id,
            error:
              error instanceof ApiError
                ? { code: error.code, message: error.message.slice(0, 2_000) }
                : { code: 'runtime_unavailable', message: 'the runtime request failed' },
          });
        }
      });
    }
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    if (finished) return;
    buffer += chunk;
    if (Buffer.byteLength(buffer) > MAX_IPC_BYTES)
      return fail('job_output_too_large', 'job runtime message exceeds 2 MiB');
    for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      try {
        const message = sandboxMessageSchema.safeParse(JSON.parse(line));
        if (!message.success) return fail('invalid_job_message');
        handle(message.data);
      } catch {
        return fail('invalid_job_message');
      }
    }
  });
  child.stderr.resume();
  child.once('error', () => fail('sandbox_unavailable'));
  child.once('close', () => {
    if (!terminalMessage) fail('job_sandbox_closed');
  });
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    reply({ kind: 'start', context });
    return await finishedResult;
  } finally {
    signal.removeEventListener('abort', onAbort);
    child.kill('SIGKILL');
  }
}

/** Start a new child for this attempt and return its report to the trusted executor. */
export async function executeJobPlan(
  invocation: JobInvocation,
  parent: AbortSignal,
  transport: typeof fetch = fetch,
): Promise<ExecutionResult> {
  const artifact = jobRunnerArtifactSchema.safeParse(invocation.artifact);
  if (
    !artifact.success ||
    Buffer.byteLength(artifact.data.javascript) > JOB_RUNTIME_LIMITS.compiledBytes ||
    hash(artifact.data.javascript) !== artifact.data.compiledDigest
  )
    return { status: 'failed', code: 'invalid_job_artifact' };

  const available = Date.parse(invocation.deadline) - Date.now();
  if (parent.aborted || !Number.isFinite(available) || available <= 0)
    return { status: 'failed', code: 'execution_timeout' };
  const reportMargin = Math.min(JOB_RUNTIME_LIMITS.reportMarginMs, Math.ceil(available / 5));
  const remaining = available - reportMargin;
  if (remaining <= 0) return { status: 'failed', code: 'execution_timeout' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), remaining);
  const signal = AbortSignal.any([parent, controller.signal]);
  let dir: string | undefined;
  try {
    const api = new JobRuntimeApi(invocation, signal, transport, available);
    const context = await api.context();
    if (context.job.id !== invocation.jobId || context.run.id !== invocation.runId)
      return { status: 'failed', code: 'invalid_job_context' };
    dir = await realpath(await mkdtemp(join(tmpdir(), 'retainer-job-')));
    return await runJobSandbox(dir, artifact.data.javascript, api, context, signal);
  } catch {
    return {
      status: 'failed',
      code: signal.aborted ? 'execution_timeout' : 'job_runtime_unavailable',
    };
  } finally {
    controller.abort();
    clearTimeout(timer);
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}
