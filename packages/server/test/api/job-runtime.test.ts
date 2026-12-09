import { randomUUID } from 'node:crypto';
import { checkJobPlan, executeJobPlan } from '@retainer/runner/job';
import { JOB_RUNTIME_PREFIX, type JobInvocation, jobReportSchema } from '@retainer/shared';
import { Hono } from 'hono';
import { generateKeyPair } from 'jose';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { jobRuntimeRoutes } from '../../src/api/routes/job-runtime.js';
import type { Caller } from '../../src/caller.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { inWorkspace } from '../../src/db/tx.js';
import { AppError } from '../../src/errors.js';
import { RunTokens } from '../../src/extension-runtime/tokens.js';
import { type AppEnv, errorResponse } from '../../src/http/response.js';
import { JobEngine } from '../../src/job-runtime/engine.js';
import type { ClaimedJobRun } from '../../src/job-runtime/types.js';
import { JobActionBroker } from '../../src/jobs/action-broker.js';
import { jobModelWorker, reserveModelAction } from '../../src/jobs/model-actions.js';
import { jobRecordActions } from '../../src/jobs/record-actions.js';
import { Jobs } from '../../src/jobs/service.js';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();
const inputSchema = { type: 'object', additionalProperties: false, properties: {} } as const;
const origin = 'https://retainer.invalid';

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('fixture row missing');
  return value;
}

it('executes a checked plan and settles its typed model answer through the real lease and ledger', async () => {
  const workspaceId = randomUUID();
  const organizationId = randomUUID();
  const userId = randomUUID();
  const sessionToken = randomUUID();
  await db.owner`insert into organizations(id,name) values(${organizationId},'Jobs runtime')`;
  await db.owner`insert into workspaces(id,organization_id,slug,name)
    values(${workspaceId},${organizationId},${workspaceId},'Jobs runtime')`;
  await db.owner`insert into users(id,name,email) values(${userId},'Operator',${`${userId}@example.test`})`;
  await db.owner`insert into organization_members(organization_id,user_id,role)
    values(${organizationId},${userId},'member')`;
  await db.owner`insert into workspace_members(organization_id,workspace_id,user_id,role)
    values(${organizationId},${workspaceId},${userId},'admin')`;
  await db.owner`insert into sessions(token,user_id,expires_at)
    values(${sessionToken},${userId},now()+interval '1 hour')`;
  const owner = {
    workspaceId,
    userId,
    actor: { type: 'user', id: userId },
    scopes: ['read', 'write', 'admin'],
    person: { id: userId, name: 'Operator', check: { kind: 'session', token: sessionToken } },
  } satisfies Caller;
  const sql = db.connect({ role: RUNTIME_ROLE });
  const jobs = new Jobs(sql, { approvalSecret: 'job-runtime-test-approval-secret' });
  const engine = new JobEngine(sql, 'job-runtime-test-ending-secret');
  const { privateKey, publicKey } = await generateKeyPair('EdDSA');
  const tokens = new RunTokens({
    issuer: origin,
    keyId: 'test',
    signingKey: privateKey,
    verificationKey: publicKey,
  });
  const source = `
    export async function main({ retainer, deliveries }: JobContext): Promise<JobReport> {
      const answer = await retainer.model({ scope: 'batch', step: 'summarize', item: deliveries[0].id }, {
        instructions: 'Summarize the task.',
        output: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
      });
      if (answer.status !== 'done') throw Error('summary unavailable');
      return { ending: { kind: 'finish', outcome: answer.result.summary }, notes: {}, log: 'Summarized', changed: true };
    }
  `;
  const { artifact } = await checkJobPlan(
    source,
    {
      input: inputSchema,
      model: true,
      objects: [],
      tools: [],
    },
    AbortSignal.timeout(10_000),
  );
  const checked = required(artifact);
  const plan = required(await jobs.createPlan(owner, 'one_off'));
  const version = required(
    await jobs.createVersion(owner, plan.id, {
      goal: 'Summarize',
      completionCriteria: 'A typed summary is recorded',
      source,
      inputSchema,
      grantCeiling: { records: [], model: true, tools: [] },
      limits: { maxRuns: 3, maxDays: 1, maxSends: 0 },
      intentSteps: { summarize: { scope: 'batch', operation: 'model.generate' } },
    }),
  );
  await jobs.recordValidation(workspaceId, plan.id, version.id, {
    status: 'valid',
    sourceDigest: version.source_digest,
    sdkVersion: version.sdk_version,
    artifact: checked,
  });
  const input = { expectedVersionId: version.id, input: {} };
  const prepared = await jobs.prepareStart(owner, plan.id, input);
  const accepted = await jobs.start(
    owner,
    plan.id,
    { ...input, approvalProof: prepared.approvalProof },
    'start',
  );
  const jobId = required(accepted.jobId);
  const claim = required(await engine.claim(workspaceId, jobId));
  const { lease } = claim;
  const effectsUntil = required(claim.run.effects_until);
  const invocation: JobInvocation = {
    kind: 'job_plan',
    protocolVersion: 1,
    releaseDigest: 'a'.repeat(64),
    jobId,
    runId: lease.runId,
    attempt: claim.run.attempt,
    apiOrigin: origin,
    runToken: await tokens.issueJob(lease, effectsUntil),
    deadline: effectsUntil.toISOString(),
    artifact: checked,
  };
  const denyTool = async () => {
    throw new Error('fixture has no extension tools');
  };
  const broker = new JobActionBroker({
    sql,
    engine,
    tool: { enqueue: denyTool, retry: denyTool },
    model: { enqueue: reserveModelAction },
    recordWrite: jobRecordActions(sql),
  });
  const app = new Hono<AppEnv>();
  app.onError((error, context) => {
    if (error instanceof AppError) return errorResponse(context, error);
    throw error;
  });
  jobRuntimeRoutes(app, tokens, broker);
  expect((await app.request(`${JOB_RUNTIME_PREFIX}run`)).status).toBe(401);
  const stop = new AbortController();
  let providerCalls = 0;
  const drive = jobModelWorker({
    sql,
    tokens,
    origin: new URL('https://model.invalid'),
    model: 'fixture-model',
    dailyLimit: 5,
    transport: async (_url, options) => {
      providerCalls++;
      const token = required(new Headers(options?.headers).get('x-api-key'));
      expect(await tokens.verifyModel(token)).toMatchObject({
        kind: 'job',
        jobId,
        runId: lease.runId,
      });
      return Response.json({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: JSON.stringify({ summary: 'Task finished' }) }],
      });
    },
  });
  const worker = drive(modelRun(claim), stop.signal);
  try {
    const sandboxFetch: typeof fetch = async (url, options) =>
      app.request(new Request(String(url), options));
    const execution = await executeJobPlan(invocation, AbortSignal.timeout(15_000), sandboxFetch);
    expect(execution).toMatchObject({
      status: 'succeeded',
      output: { report: { ending: { kind: 'finish', outcome: 'Task finished' } } },
    });
    const { report: usable } = z.object({ report: jobReportSchema }).parse(execution.output);
    await expect(engine.settle(lease, usable)).resolves.toMatchObject({ state: 'done' });
    expect(providerCalls).toBe(1);
    expect(
      await inWorkspace(
        sql,
        workspaceId,
        (tx) => tx`select status,result from job_actions where job_id=${jobId}`,
      ),
    ).toEqual([{ status: 'done', result: { summary: 'Task finished' } }]);
    expect(
      (
        await app.request(`${JOB_RUNTIME_PREFIX}run`, {
          headers: { authorization: `Bearer ${invocation.runToken}` },
        })
      ).status,
    ).toBe(409);
  } finally {
    stop.abort();
    await worker;
  }
});

function modelRun(claim: ClaimedJobRun) {
  return {
    lease: claim.lease,
    attempt: claim.run.attempt,
    effectsUntil: required(claim.run.effects_until),
  };
}
