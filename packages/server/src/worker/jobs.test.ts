import { randomUUID } from 'node:crypto';
import type { ExecutionResult } from '@retainer/extension';
import {
  JOB_RUNNER_FUNCTION_ID,
  JOB_RUNNER_REGISTRATION_ID,
  JOB_SDK_VERSION,
} from '@retainer/shared';
import { expect, it, vi } from 'vitest';
import { type JobExecution, JobExecutor } from './jobs.js';

const digest = 'a'.repeat(64);
const executable = {
  registrationId: JOB_RUNNER_REGISTRATION_ID,
  functionId: JOB_RUNNER_FUNCTION_ID,
  releaseDigest: digest,
  packageDigest: digest,
  handlerDigest: digest,
  runtimeVersion: 'node24' as const,
  driverTarget: 'job-runner',
};
const claim = (): JobExecution => ({
  lease: { workspaceId: randomUUID(), jobId: randomUUID(), runId: randomUUID(), fence: '1' },
  attempt: 1,
  effectsUntil: new Date(Date.now() + 10_000),
  artifact: {
    sdkVersion: JOB_SDK_VERSION,
    sourceDigest: digest,
    sdkDigest: digest,
    compiledDigest: digest,
    javascript: 'export function main() {}',
  },
});
const report = { ending: { kind: 'finish', outcome: 'done' }, notes: {}, log: '', changed: false };
const success: ExecutionResult = { status: 'succeeded', output: { report, logs: [] } };

function configure(overrides: Partial<ConstructorParameters<typeof JobExecutor>[0]> = {}) {
  const options: ConstructorParameters<typeof JobExecutor>[0] = {
    discover: vi.fn(async () => []),
    claim: vi.fn(async () => null),
    settle: vi.fn(async () => undefined),
    fail: vi.fn(async () => undefined),
    tokens: { issueJob: vi.fn(async () => 'rt_job_fixture') },
    driver: { invoke: vi.fn(async (): Promise<ExecutionResult> => success) },
    executable,
    apiOrigin: 'https://retainer.invalid',
    concurrency: 2,
    onError: vi.fn(),
    ...overrides,
  };
  return { options, executor: new JobExecutor(options) };
}

it('refills a free worker slot while another leased run is still executing', async () => {
  const work = Array.from({ length: 3 }, claim);
  const [slow, fast, next] = work;
  const released = new AbortController();
  const invoke = vi.fn<ConstructorParameters<typeof JobExecutor>[0]['driver']['invoke']>(
    async (_executable, invocation) => {
      if (invocation.runId === slow?.lease.runId) {
        await new Promise<void>((resolve) =>
          released.signal.addEventListener('abort', () => resolve(), { once: true }),
        );
      }
      if (invocation.runId === next?.lease.runId) released.abort();
      return success;
    },
  );
  const { executor, options } = configure({
    discover: async () => work.map((item) => item.lease.workspaceId),
    claim: async (workspaceId) => {
      const index = work.findIndex((item) => item.lease.workspaceId === workspaceId);
      if (index < 0) return null;
      return work.splice(index, 1)[0] ?? null;
    },
    driver: { invoke },
  });
  expect(
    await executor.run({ signal: AbortSignal.timeout(2_000), idleMs: 5, idleTimeoutMs: 15 }),
  ).toEqual({ claimed: 3 });
  expect(options.settle).toHaveBeenCalledWith(fast?.lease, report);
  expect(options.settle).toHaveBeenCalledWith(slow?.lease, report);
  expect(options.settle).toHaveBeenCalledWith(next?.lease, report);
  expect(options.onError).not.toHaveBeenCalled();
});

it('honors the hosted claim cutoff and leaves an interrupted sandbox to lease recovery', async () => {
  const stop = new AbortController();
  const run = claim();
  const { executor, options } = configure({
    driver: {
      invoke: async (_target, _invocation, signal) => {
        stop.abort();
        expect(signal.aborted).toBe(true);
        return success;
      },
    },
  });
  expect(await executor.run({ signal: stop.signal, claimUntil: Date.now() - 1 })).toEqual({
    claimed: 0,
  });
  expect(options.discover).not.toHaveBeenCalled();
  await executor.execute(run, stop.signal);
  expect(options.settle).not.toHaveBeenCalled();
  expect(options.fail).not.toHaveBeenCalled();
});

it.each(['validate', 'preview'] as const)(
  'claims other workspaces while %s is in progress',
  async (operation) => {
    const stop = new AbortController();
    const run = claim();
    const draftWorkspace = randomUUID();
    let markStarted!: () => void;
    let finishCheck!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const checkFinished = new Promise<void>((resolve) => {
      finishCheck = resolve;
    });
    const check = vi.fn(async (workspaceId: string) => {
      expect(workspaceId).toBe(draftWorkspace);
      markStarted();
      await checkFinished;
      return true;
    });
    const { executor, options } = configure({
      discover: async () => [draftWorkspace, run.lease.workspaceId],
      claim: async (workspaceId) => {
        if (workspaceId !== run.lease.workspaceId) return null;
        await started;
        return run;
      },
      [operation]: check,
      settle: async () => stop.abort(),
    });
    const done = executor.run({ signal: stop.signal, idleMs: 5 });
    try {
      await vi.waitFor(() => expect(stop.signal.aborted).toBe(true));
    } finally {
      finishCheck();
      stop.abort();
      await done;
    }
    expect(options.onError).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledOnce();
  },
);

it('rotates discovery from the final workspace it tried to claim', async () => {
  const stop = new AbortController();
  const first = claim();
  const second = claim();
  const discover = vi.fn(async (_limit: number, after: string | null) =>
    after ? [second.lease.workspaceId] : [first.lease.workspaceId, second.lease.workspaceId],
  );
  const { executor } = configure({
    discover,
    concurrency: 1,
    claim: async (workspace) => (workspace === first.lease.workspaceId ? first : second),
    settle: async (lease) => {
      if (lease.jobId === second.lease.jobId) stop.abort();
    },
  });
  expect(await executor.run({ signal: stop.signal, idleMs: 5 })).toEqual({ claimed: 2 });
  expect(discover.mock.calls).toEqual([
    [4, null],
    [4, first.lease.workspaceId],
  ]);
});

it('claims live work and validates independently while one preview holds its rotating slot', async () => {
  const stop = new AbortController();
  const resumePreview = new AbortController();
  const first = randomUUID();
  const second = randomUUID();
  const live = claim();
  const pending = [live];
  const preview = vi.fn(async (workspace: string) => {
    if (workspace === first && !resumePreview.signal.aborted)
      await new Promise<void>((resolve) => {
        resumePreview.signal.addEventListener('abort', () => resolve(), { once: true });
      });
    if (workspace === second) stop.abort();
    return true;
  });
  const validate = vi.fn(async () => true);
  const { executor, options } = configure({
    concurrency: 1,
    discover: async (_limit, after) =>
      after === first ? [second, live.lease.workspaceId] : [first, live.lease.workspaceId],
    claim: async (workspace) =>
      workspace === live.lease.workspaceId && preview.mock.calls.length > 0
        ? (pending.shift() ?? null)
        : null,
    preview,
    validate,
  });
  const done = executor.run({ signal: stop.signal, idleMs: 10 });
  try {
    await vi.waitFor(() => {
      expect(options.settle).toHaveBeenCalledWith(live.lease, report);
      expect(validate).toHaveBeenCalled();
    });
    expect(preview.mock.calls).toEqual([[first, stop.signal]]);
    resumePreview.abort();
    await vi.waitFor(() => expect(stop.signal.aborted).toBe(true));
  } finally {
    resumePreview.abort();
    stop.abort();
    await done;
  }
  expect(preview.mock.calls).toEqual([
    [first, stop.signal],
    [second, stop.signal],
  ]);
  expect(options.onError).not.toHaveBeenCalled();
});
