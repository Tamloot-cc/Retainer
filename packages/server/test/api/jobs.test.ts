import { createHash, randomUUID } from 'node:crypto';
import { checkJobPlan } from '@retainer/runner/job';
import type {
  JobDraftCard,
  JobPlan,
  JobPlanVersion,
  JobStartReceipt,
  PreparedJob,
} from '@retainer/shared';
import { expect, it } from 'vitest';
import { createJobsApi } from '../../src/api/routes/jobs-service.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { inWorkspace } from '../../src/db/tx.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { Jobs } from '../../src/jobs/service.js';
import { applyTemplate } from '../../src/templates/apply.js';
import { createOrganization, setOrganizationMember } from '../../src/workspaces/organizations.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { ORIGIN, startAccountsApp } from '../helpers/accounts.js';
import { RUNTIME_SECRET } from '../helpers/agent.js';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();
const schema = { type: 'object', properties: {}, additionalProperties: false } as const;
const source = `export async function main(_context: JobContext): Promise<JobReport> {
  return { ending: { kind: 'finish', outcome: 'Complete' }, notes: {}, log: 'Complete', changed: true };
}`;
const versionInput = {
  goal: 'Finish this job',
  completionCriteria: 'The job is complete',
  source,
  inputSchema: schema,
  grantCeiling: { records: [], tools: [], model: false },
  intentSteps: {},
  limits: { maxRuns: 1, maxDays: 1, maxSends: 0 },
};

async function setup() {
  const sql = db.connect({ role: RUNTIME_ROLE });
  const catalog = new ExtensionCatalog([]).runtime;
  const service = new Jobs(sql, { catalog, approvalSecret: 'api-test-approval-secret' });
  const app = startAccountsApp(db, {
    jobs: createJobsApi(sql, service, { catalog, model: false, agent: false }),
    agent: { runtimeSecret: RUNTIME_SECRET, readStoreUrl: db.url },
  });
  const profile = { name: 'Ada', email: 'ada-job@example.test', sub: 'demo-jobs-ada' };
  const person = await app.signIn(profile);
  const org = await createOrganization(db.owner, { name: 'Jobs API' });
  await setOrganizationMember(db.owner, {
    organization: org.id,
    email: profile.email,
    role: 'owner',
  });
  const workspace = await createWorkspace(db.owner, {
    name: 'Jobs API',
    slug: `jobs-api-${randomUUID().slice(0, 8)}`,
    organization: org.id,
  });

  const request = (
    path: string,
    options: { body?: unknown; cookie?: string; key?: string } = {},
  ) => {
    const headers = new Headers({
      origin: ORIGIN,
      'x-retainer-client': 'web',
      'x-retainer-workspace': workspace.id,
    });
    if (options.cookie !== '') headers.set('cookie', options.cookie ?? person.cookie);
    if (options.key) headers.set('idempotency-key', options.key);
    if (options.body !== undefined) headers.set('content-type', 'application/json');
    return app.api.request(`${ORIGIN}${path}`, {
      headers,
      ...(options.body !== undefined ? { method: 'POST', body: JSON.stringify(options.body) } : {}),
    });
  };
  return { app, person, profile, request, service, sql, workspace };
}

it('lets a chat stage a draft and only the reviewing session replay its Start', async () => {
  const { app, profile, request, service, workspace } = await setup();
  const second = await app.signIn(profile);
  const agent = (path: string, token: string, body: unknown) =>
    app.api.request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const me = await request('/v1/me');
  expect(await me.json()).toMatchObject({ jobsAvailable: true });
  const created = await request('/v1/agent/chats', { body: { client: 'web' } });
  expect(created.status).toBe(201);
  const chat = (await created.json()) as { id: string };
  const token = await request(`/v1/agent/chats/${chat.id}/token`, { body: {} });
  expect(token.status).toBe(200);
  const stream = (await token.json()) as { token: string };
  const claimed = await agent(`/v1/agent/runtime/sessions/${chat.id}/claim`, RUNTIME_SECRET, {
    streamToken: stream.token,
  });
  expect(claimed.status).toBe(200);
  const { turnToken } = (await claimed.json()) as { turnToken: string };
  const staged = await agent(`/v1/agent/runtime/sessions/${chat.id}/tools/prepare_job`, turnToken, {
    toolCallId: randomUUID(),
    input: { kind: 'one_off', input: {}, version: versionInput },
  });
  const answer = (await staged.json()) as { ok?: boolean; output?: JobDraftCard };
  expect(answer.ok, JSON.stringify(answer)).toBe(true);
  expect(answer.output?.kind).toBe('job_start');
  if (answer.output?.kind !== 'job_start') throw new Error('no Start card');
  const { planId, requestId, start } = answer.output;
  expect(await db.owner`select id from jobs where workspace_id=${workspace.id}`).toEqual([]);
  const draft = await request(`/v1/job-plans/${planId}`);
  expect(draft.status).toBe(200);
  const { versions } = (await draft.json()) as JobPlan & { versions: JobPlanVersion[] };
  expect(versions[0]?.validation.status).toBe('pending');
  expect(versions[0]?.source).toBe(source);
  expect((await request(`/v1/job-plans/${planId}/jobs/prepare`, { body: start })).status).toBe(409);

  const checked = await checkJobPlan(
    source,
    { objects: [], tools: [], model: false, input: schema },
    AbortSignal.timeout(15_000),
  );
  expect(checked.problems).toEqual([]);
  if (!checked.artifact) throw new Error('no compiled artifact');
  await service.recordValidation(workspace.id, planId, start.expectedVersionId, {
    status: 'valid',
    sourceDigest: checked.artifact.sourceDigest,
    sdkVersion: '1',
    artifact: checked.artifact,
  });

  const reviewed = await request(`/v1/job-plans/${planId}/jobs/prepare`, { body: start });
  expect(reviewed.status).toBe(200);
  const prepared = (await reviewed.json()) as PreparedJob;
  expect(prepared).toMatchObject({ source, input: {} });
  const path = `/v1/job-plans/${planId}/jobs`;
  const body = { ...start, approvalProof: prepared.approvalProof };
  expect((await request(path, { body, key: requestId, cookie: second.cookie })).status).toBe(409);
  const started = await request(path, { body, key: requestId });
  expect(started.status).toBe(202);
  const receipt = (await started.json()) as JobStartReceipt;
  expect(await (await request(path, { body, key: requestId })).json()).toEqual(receipt);
  expect(await (await request(`${path}/starts/${requestId}`)).json()).toEqual(receipt);
  expect(
    await (await request(`${path}/starts/${requestId}`, { cookie: second.cookie })).json(),
  ).toBeNull();
  expect((await request(`${path}/starts/${requestId}`, { cookie: '' })).status).toBe(401);

  const job = await request(`/v1/jobs/${receipt.jobId}`);
  expect(job.status).toBe(200);
  expect(await job.json()).toMatchObject({ goal: versionInput.goal, canControl: true });
});

it('rejects a changed input, version or focus before writing any Start state', async () => {
  const { person, request, service, sql, workspace } = await setup();
  await inWorkspace(sql, workspace.id, (tx) =>
    applyTemplate(tx, {
      workspaceId: workspace.id,
      actor: { type: 'user', id: person.userId, name: 'Ada' },
      scopes: ['admin', 'read', 'write', 'schema:write'],
      name: 'starter',
      trusted: true,
    }),
  );
  const createFocus = async (title: string) => {
    const response = await request('/v1/objects/task/records', { body: { values: { title } } });
    expect(response.status).toBe(201);
    return ((await response.json()) as { id: string }).id;
  };
  const focusRecordId = await createFocus('Friday appointment');
  const alternateFocus = await createFocus('Monday appointment');
  const planResponse = await request('/v1/job-plans', { body: { kind: 'one_off' } });
  expect(planResponse.status).toBe(201);
  const plan = (await planResponse.json()) as JobPlan;
  const planPath = `/v1/job-plans/${plan.id}`;
  const path = `${planPath}/jobs`;
  const inputSchema = {
    ...schema,
    properties: { contact: { type: 'string' } },
    required: ['contact'],
  };
  const javascript = source.replace('_context: JobContext): Promise<JobReport>', '_context)');
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  const validatedVersion = async (goal: string) => {
    const response = await request(`${planPath}/versions`, {
      body: { ...versionInput, inputSchema, goal },
    });
    expect(response.status).toBe(202);
    const version = (await response.json()) as JobPlanVersion;
    await service.recordValidation(workspace.id, plan.id, version.id, {
      status: 'valid',
      sourceDigest: digest(source),
      sdkVersion: '1',
      artifact: {
        sdkVersion: 1,
        sourceDigest: digest(source),
        compiledDigest: digest(javascript),
        sdkDigest: 'a'.repeat(64),
        javascript,
      },
    });
    return version.id;
  };
  const expectedVersionId = await validatedVersion('Confirm the Friday appointment');
  const alternateVersion = await validatedVersion('Confirm both appointments');
  const start = { expectedVersionId, focusRecordId, input: { contact: 'Dana Reed' } };
  const reviewed = await request(`${path}/prepare`, { body: start });
  expect(reviewed.status).toBe(200);
  const prepared = (await reviewed.json()) as PreparedJob;
  expect(prepared).toMatchObject({
    versionId: expectedVersionId,
    source,
    focus: { id: focusRecordId, label: 'Friday appointment' },
    input: start.input,
  });

  const key = randomUUID();
  for (const changed of [
    { ...start, input: { contact: 'Alex Reed' } },
    { ...start, expectedVersionId: alternateVersion },
    { ...start, focusRecordId: alternateFocus },
  ]) {
    const alternative = await request(`${path}/prepare`, { body: changed });
    expect(alternative.status).toBe(200);
    const rejected = await request(path, {
      body: { ...changed, approvalProof: prepared.approvalProof },
      key,
    });
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({ error: { code: 'job_approval_changed' } });
  }
  expect(await (await request(`${path}/starts/${key}`)).json()).toBeNull();
  expect(await db.owner`select id from jobs where workspace_id=${workspace.id}`).toEqual([]);
  expect(await db.owner`select id from job_inbox where workspace_id=${workspace.id}`).toEqual([]);
  expect(await db.owner`select id from job_delivery_receipts where plan_id=${plan.id}`).toEqual([]);
  expect(
    await db.owner`select id from job_plan_versions where plan_id=${plan.id} and approved_at is not null`,
  ).toEqual([]);
  expect(
    await db.owner`select status,active_version_id from job_plans where id=${plan.id}`,
  ).toEqual([{ status: 'draft', active_version_id: null }]);
  const accepted = await request(path, {
    body: { ...start, approvalProof: prepared.approvalProof },
    key,
  });
  expect(accepted.status).toBe(202);
});
