import { randomUUID } from 'node:crypto';
import {
  JOB_RUNTIME_LIMITS,
  JOB_RUNTIME_PREFIX,
  JOB_SDK_VERSION,
  type JobInvocation,
  type JobRuntimeContext,
} from '@retainer/shared';
import { expect, it, vi } from 'vitest';
import { handle } from './handle.js';
import { checkJobPlan, executeJobPlan, type JobSdkDescription } from './job.js';

const description: JobSdkDescription = {
  input: { type: 'object', properties: {}, additionalProperties: false },
  objects: [],
  model: true,
  agent: true,
  tools: [
    {
      name: 'gmail_send_email',
      input: {
        type: 'object',
        properties: { body: { type: 'string' } },
        required: ['body'],
      },
      output: {
        type: 'object',
        properties: { threadId: { type: 'string' } },
        required: ['threadId'],
      },
    },
  ],
};
const done =
  "{ ending: { kind: 'finish', outcome: 'sent' }, notes: {}, log: 'Finished', changed: true }";
const deadline = () => new Date(Date.now() + 30_000).toISOString();

it.skipIf(process.versions.node.split('.')[0] !== '24')(
  'compiles a plan through the private Node 24 runner protocol',
  async () => {
    const releaseDigest = 'a'.repeat(64);
    vi.stubEnv('RETAINER_BUNDLED_RELEASE_DIGEST', releaseDigest);
    try {
      const check = JSON.stringify({
        kind: 'job_check',
        protocolVersion: 1,
        releaseDigest,
        apiOrigin: 'https://retainer.invalid',
        deadline: deadline(),
        source: `export async function main(): Promise<JobReport> { return ${done}; }\n/*${'a'.repeat(JOB_RUNTIME_LIMITS.sourceBytes - 250)}*/`,
        description,
      });
      expect(Buffer.byteLength(check)).toBeGreaterThan(512 * 1024);
      await expect(handle(check, 'job')).resolves.toMatchObject({
        status: 'succeeded',
        output: { problems: [], artifact: { sdkVersion: JOB_SDK_VERSION } },
      });
      await expect(handle(check, 'verify')).resolves.toEqual({
        status: 'failed',
        code: 'invalid_invocation',
      });
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

async function fixture(source: string) {
  const check = await checkJobPlan(source, description, AbortSignal.timeout(10_000));
  expect(check.problems).toEqual([]);
  if (!check.artifact) throw new Error('expected compiled plan');
  const now = new Date().toISOString();
  const jobId = randomUUID();
  const runId = randomUUID();
  const deliveryId = randomUUID();
  const context: JobRuntimeContext = {
    job: {
      id: jobId,
      goal: 'Summarize the task',
      completionCriteria: 'Email accepted',
      input: {},
      focusRecordId: null,
      notes: {},
      timer: null,
      previous: null,
      sendAllowedAt: null,
    },
    run: { id: runId, now, timeZone: 'UTC', finalReason: null },
    deliveries: [
      { id: deliveryId, kind: 'start', receivedAt: now, payload: { receiptId: randomUUID() } },
    ],
    history: { items: [], nextCursor: null },
  };
  const invocation: JobInvocation = {
    kind: 'job_plan',
    protocolVersion: 1,
    releaseDigest: 'a'.repeat(64),
    jobId,
    runId,
    attempt: 1,
    deadline: deadline(),
    apiOrigin: 'https://retainer.invalid',
    runToken: 'job-fixture',
    artifact: check.artifact,
  };
  return { context, invocation, deliveryId };
}

it('rejects a main without a report and checks the types of granted tools', async () => {
  const signal = AbortSignal.timeout(10_000);
  const missing = await checkJobPlan('export async function main() {}', description, signal);
  expect(missing.artifact).toBeUndefined();
  expect(missing.problems).toEqual(
    expect.arrayContaining([expect.objectContaining({ part: 'code' })]),
  );
  const wrongBody = await checkJobPlan(
    `export async function main({ retainer }: JobContext): Promise<JobReport> {
      await retainer.tools.call({scope: 'job', step: 'send', item: 'one'}, 'gmail_send_email', { body: 8 });
      return ${done};
    }`,
    description,
    signal,
  );
  expect(wrongBody.artifact).toBeUndefined();
}, 15_000);

it('refuses the any type and catches a misread send status', async () => {
  const signal = AbortSignal.timeout(10_000);
  const send = `await retainer.tools.call({ scope: 'job', step: 'send', item: 'one' }, 'gmail_send_email', { body: 'hi' })`;
  // The Clinic Demo job's bug: a cast to any hid that a send ends 'done', never 'ok'.
  const cast = await checkJobPlan(
    `export async function main({ retainer }: JobContext): Promise<JobReport> {
      const res: any = ${send};
      if (res.status !== 'ok') throw new Error('unresolved');
      return ${done};
    }`,
    description,
    signal,
  );
  expect(cast.artifact).toBeUndefined();
  expect(cast.problems).toEqual([expect.objectContaining({ code: 'explicit_any', at: '2:18' })]);
  const typed = await checkJobPlan(
    `export async function main({ retainer }: JobContext): Promise<JobReport> {
      const res = ${send};
      if (res.status !== 'ok') throw new Error('unresolved');
      return ${done};
    }`,
    description,
    signal,
  );
  expect(typed.problems).toEqual([expect.objectContaining({ code: 'TS2367' })]);
}, 15_000);

it('types both history surfaces as action metadata', async () => {
  await fixture(`
    export async function main({ history, retainer }: JobContext): Promise<JobReport> {
      for (const page of [history, await retainer.history()]) {
        for (const item of page.items) {
          if (item.status === 'pending') continue;
          if (item.status === 'done') {
            // @ts-expect-error History does not include stored effect results.
            console.log(item.result);
          }
          console.log(item.actionId, item.intentKey, item.operation, item.errorCode);
        }
      }
      return ${done};
    }
  `);
}, 15_000);

it('assembles a complete delivery batch larger than one runtime response', async () => {
  const { context, invocation } = await fixture(`
    export async function main({ deliveries }: JobContext): Promise<JobReport> {
      if (deliveries.length !== 320) throw Error('incomplete batch');
      for (let index = 0; index < deliveries.length; index++) {
        const delivery = deliveries[index];
        if (delivery.kind !== 'note' || !delivery.payload.text.startsWith(index + ':')) {
          throw Error('delivery order changed');
        }
      }
      return ${done};
    }
  `);
  const deliveries: JobRuntimeContext['deliveries'] = Array.from({ length: 320 }, (_, index) => ({
    id: randomUUID(),
    kind: 'note',
    receivedAt: context.run.now,
    payload: { author: { type: 'user', id: randomUUID() }, text: `${index}: ${'x'.repeat(3900)}` },
  }));
  expect(Buffer.byteLength(JSON.stringify(deliveries))).toBeGreaterThan(1_048_576);
  const transport: typeof fetch = async (url) => {
    const after = new URL(String(url)).searchParams.get('deliveryAfter');
    if (after === null) return Response.json({ ...context, deliveries });
    const start = Number(after);
    const end = Math.min(start + 12, deliveries.length);
    return Response.json({
      ...context,
      deliveries: deliveries.slice(start, end),
      nextDeliveryCursor: end < deliveries.length ? String(end) : null,
    });
  };
  await expect(
    executeJobPlan(invocation, AbortSignal.timeout(10_000), transport),
  ).resolves.toMatchObject({ status: 'succeeded' });
}, 15_000);

it('executes one- and two-second plans but never loads an expired attempt', async () => {
  const { context, invocation } = await fixture(`
    export async function main(): Promise<JobReport> { return ${done}; }
  `);
  const transport = vi.fn<typeof fetch>(async () => Response.json(context));
  for (const milliseconds of [1000, 2000]) {
    await expect(
      executeJobPlan(
        { ...invocation, deadline: new Date(Date.now() + milliseconds).toISOString() },
        AbortSignal.timeout(10_000),
        transport,
      ),
    ).resolves.toMatchObject({
      status: 'succeeded',
      output: { report: { ending: { kind: 'finish' } } },
    });
  }
  expect(transport).toHaveBeenCalledTimes(2);
  transport.mockClear();
  await expect(
    executeJobPlan(
      { ...invocation, deadline: new Date(Date.now() - 1).toISOString() },
      AbortSignal.timeout(10_000),
      transport,
    ),
  ).resolves.toEqual({ status: 'failed', code: 'execution_timeout' });
  expect(transport).not.toHaveBeenCalled();
}, 15_000);

it('runs fixed steps in a fresh child on every attempt and keeps logical intent keys', async () => {
  const { context, invocation, deliveryId } = await fixture(`
    let starts = 0;
    export async function main({ retainer, deliveries, run }: JobContext): Promise<JobReport> {
      if (++starts !== 1 || Date.now() !== Date.parse(run.now)) throw Error('dirty child');
      for (const delivery of deliveries) {
        const summary = await retainer.model({scope: 'batch', step: 'summarize', item: delivery.id}, {
          instructions: 'Summarize', output: {type: 'object', properties: {text: {type: 'string'}}, required: ['text']},
        });
        if (summary.status !== 'done') throw Error('summary unavailable');
        const sent = await retainer.tools.call({scope: 'job', step: 'send', item: delivery.id},
          'gmail_send_email', { body: summary.result.text });
        if (sent.status !== 'done') throw Error('send not confirmed');
      }
      return ${done};
    }`);
  const requests: unknown[] = [];
  const modelId = randomUUID();
  const sendId = randomUUID();
  let firstSend = true;
  const transport: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer job-fixture');
    if (path === `${JOB_RUNTIME_PREFIX}run`) return Response.json(context);
    if (path === `${JOB_RUNTIME_PREFIX}effects/${sendId}`)
      return Response.json({
        actionId: sendId,
        status: 'done',
        result: { threadId: 'thread-one' },
      });
    expect(path).toBe(`${JOB_RUNTIME_PREFIX}effects`);
    const request = JSON.parse(String(init?.body));
    requests.push(request);
    if (request.kind === 'model')
      return Response.json({ actionId: modelId, status: 'done', result: { text: 'Summary' } });
    if (firstSend) {
      firstSend = false;
      return Response.json({ actionId: sendId, status: 'pending' });
    }
    return Response.json({ actionId: sendId, status: 'done', result: { threadId: 'thread-one' } });
  };
  for (const attempt of [1, 2]) {
    const result = await executeJobPlan(
      { ...invocation, attempt },
      AbortSignal.timeout(10_000),
      transport,
    );
    expect(result).toMatchObject({
      status: 'succeeded',
      output: { report: { ending: { kind: 'finish', outcome: 'sent' } } },
    });
  }
  expect(requests.slice(0, 2)).toEqual(requests.slice(2));
  expect(requests[1]).toMatchObject({
    intent: { scope: 'job', step: 'send', item: deliveryId },
    input: { body: 'Summary' },
  });
}, 15_000);

it('passes normalized ending proofs through the private report channel', async () => {
  const { context, invocation } = await fixture(`
    export async function main({ retainer }: JobContext): Promise<JobReport> {
      const { ending, proof } = await retainer.validateEnding({ kind: 'wait', next: { reason: 'check', delayMs: 60000 } });
      return { ending, endingProof: proof, notes: {}, log: 'Waiting', changed: false };
    }`);
  const at = new Date(Date.now() + 60_000).toISOString();
  const transport: typeof fetch = async (url) =>
    new URL(String(url)).pathname.endsWith('/run')
      ? Response.json(context)
      : Response.json({
          ending: { kind: 'wait', next: { at, reason: 'check' } },
          proof: 'server-proof',
        });
  await expect(
    executeJobPlan(invocation, AbortSignal.timeout(10_000), transport),
  ).resolves.toMatchObject({
    status: 'succeeded',
    output: { report: { ending: { kind: 'wait', next: { at } }, endingProof: 'server-proof' } },
  });
});

it('checks the artifact and the report even if compilation was bypassed by plan code', async () => {
  const { context, invocation } = await fixture(`
    export async function main(): Promise<JobReport> { return {} as JobReport; }
  `);
  const transport: typeof fetch = async () => Response.json(context);
  const signal = AbortSignal.timeout(10_000);
  await expect(executeJobPlan(invocation, signal, transport)).resolves.toEqual({
    status: 'failed',
    code: 'invalid_job_report',
  });
  await expect(
    executeJobPlan(
      {
        ...invocation,
        artifact: { ...invocation.artifact, javascript: 'export function main() {}' },
      },
      signal,
      transport,
    ),
  ).resolves.toEqual({ status: 'failed', code: 'invalid_job_artifact' });
});

it('runs a 200,000-character Hebrew playbook through the sandbox and preserves limit errors', async () => {
  const playbook = 'א'.repeat(200_000);
  const { invocation, context } =
    await fixture(`export async function main({retainer}: JobContext): Promise<JobReport> {
    const visit = await retainer.agent({scope:'batch',step:'agent',item:'visit'}, {instructions:${JSON.stringify(playbook)}});
    if (visit.status !== 'done') throw Error('agent failed');
    return visit.result;
  }`);
  let reject = false;
  const transport = vi.fn<typeof fetch>(async (url, options) => {
    if (String(url).includes('/run?')) return Response.json(context);
    const body = JSON.parse(String(options?.body));
    expect(body.input.instructions).toBe(playbook);
    if (!reject)
      return Response.json({
        actionId: randomUUID(),
        status: 'done',
        result: {
          ending: { kind: 'finish', outcome: 'Done' },
          notes: {},
          log: 'Done',
          changed: false,
        },
      });
    return Response.json(
      {
        error: {
          code: 'invalid_agent_request',
          message: 'agent instructions exceed 200,000 characters',
        },
      },
      { status: 422 },
    );
  });
  await expect(
    executeJobPlan(invocation, AbortSignal.timeout(20_000), transport),
  ).resolves.toMatchObject({ status: 'succeeded' });
  reject = true;
  await expect(executeJobPlan(invocation, AbortSignal.timeout(20_000), transport)).resolves.toEqual(
    {
      status: 'failed',
      code: 'invalid_agent_request',
      message: 'agent instructions exceed 200,000 characters',
    },
  );
}, 30_000);
