import { randomUUID } from 'node:crypto';
import { checkJobPlan } from '@retainer/runner/job';
import type {
  JobBulkReview,
  JobBulkReviewLink,
  JobBulkStartReceipt,
  JobDraftCard,
  JobPlan,
  JobPlanVersion,
  JobStartReceipt,
  PreparedJob,
  PreparedJobBatch,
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

it('returns a browser-held bulk review, discloses the pinned code, and confirms its exact request', async () => {
  const sql = db.connect({ role: RUNTIME_ROLE });
  const catalog = new ExtensionCatalog([]).runtime;
  const service = new Jobs(sql, { catalog, approvalSecret: 'api-test-bulk-secret' });
  const app = startAccountsApp(db, {
    jobs: createJobsApi(sql, service, { catalog, model: false, agent: false }),
  });
  const profile = { name: 'Review owner', email: 'bulk-job@example.test', sub: 'demo-jobs-bulk' };
  const person = await app.signIn(profile);
  const organization = await createOrganization(db.owner, { name: 'Bulk review API' });
  await setOrganizationMember(db.owner, {
    organization: organization.id,
    email: profile.email,
    role: 'owner',
  });
  const workspace = await createWorkspace(db.owner, {
    name: 'Bulk review API',
    slug: 'bulk-review-api',
    organization: organization.id,
  });
  const req = (path: string, body?: unknown) =>
    app.v1(path, {
      cookie: person.cookie,
      workspace: workspace.id,
      ...(body === undefined ? {} : { method: 'POST', body }),
    });
  const template = await inWorkspace(sql, workspace.id, (tx) =>
    applyTemplate(tx, {
      workspaceId: workspace.id,
      actor: { type: 'user', id: person.userId },
      scopes: ['admin', 'schema:write'],
      name: 'starter',
      trusted: true,
    }),
  );
  expect(template.status).toBe('applied');
  const createdRecord = await req('/v1/objects/task/records', {
    values: { title: 'Bulk selection' },
  });
  expect(createdRecord.status).toBe(201);
  const { record } = (await createdRecord.json()) as { record: { id: string } };
  const [object] = await db.owner<
    { object_type_id: string }[]
  >`select object_type_id from records where id=${record.id}`;
  if (!object) throw new Error('missing fixture task');

  const planResponse = await req('/v1/job-plans', { kind: 'shared' });
  expect(planResponse.status).toBe(201);
  const plan = (await planResponse.json()) as JobPlan;
  const path = `/v1/job-plans/${plan.id}`;
  const drafted = await req(`${path}/versions`, {
    ...versionInput,
    recordAction: { objectTypeId: object.object_type_id, label: 'Run this job' },
  });
  expect(drafted.status).toBe(202);
  const version = (await drafted.json()) as JobPlanVersion;
  const checked = await checkJobPlan(
    source,
    { objects: [], tools: [], model: false, input: schema },
    AbortSignal.timeout(15_000),
  );
  if (!checked.artifact) throw new Error('missing compiled fixture');
  await service.recordValidation(workspace.id, plan.id, version.id, {
    status: 'valid',
    sourceDigest: checked.artifact.sourceDigest,
    sdkVersion: '1',
    artifact: checked.artifact,
  });
  expect(
    (await req(`${path}/versions/${version.id}/approve`, { expectedActiveVersionId: null })).status,
  ).toBe(200);

  const input = { expectedVersionId: version.id, recordIds: [record.id], input: {} };
  const staged = await req(`${path}/jobs/bulk-reviews`, input);
  expect(staged.status).toBe(201);
  const link = (await staged.json()) as JobBulkReviewLink;
  expect(link.path).toBe(
    `/app/w/${workspace.slug}/jobs/plans/${plan.id}?bulkReview=${link.reviewId}`,
  );
  const reviewPath = `${path}/jobs/bulk-reviews/${link.reviewId}`;
  const review = (await (await req(reviewPath)).json()) as JobBulkReview;
  expect(review).toMatchObject({ status: 'pending', input });
  const summary = (await (
    await req(`${path}/jobs/bulk-prepare`, review.input)
  ).json()) as PreparedJobBatch;
  expect(summary).toMatchObject({
    versionId: version.id,
    instructions: source,
    input: {},
    records: [{ id: record.id }],
  });
  expect((await req(`${reviewPath}/confirm`, { approvalProof: 'f'.repeat(64) })).status).toBe(409);
  const confirmed = await req(`${reviewPath}/confirm`, { approvalProof: summary.approvalProof });
  expect(confirmed.status).toBe(202);
  const receipt = (await confirmed.json()) as JobBulkStartReceipt;
  expect(receipt.items).toEqual([
    { recordId: record.id, jobId: expect.any(String), receiptId: expect.any(String) },
  ]);
  expect(await (await req(reviewPath)).json()).toMatchObject({ status: 'confirmed', receipt });
});

it('lets a chat stage a draft and only the reviewing session replay its Start', async () => {
  const sql = db.connect({ role: RUNTIME_ROLE });
  const catalog = new ExtensionCatalog([]).runtime;
  const service = new Jobs(sql, { catalog, approvalSecret: 'api-test-approval-secret' });
  const app = startAccountsApp(db, {
    jobs: createJobsApi(sql, service, { catalog, model: false, agent: false }),
    agent: { runtimeSecret: RUNTIME_SECRET, readStoreUrl: db.url },
  });
  const profile = { name: 'Ada', email: 'ada-job@example.test', sub: 'demo-jobs-ada' };
  const person = await app.signIn(profile);
  const second = await app.signIn(profile);
  const org = await createOrganization(db.owner, { name: 'Jobs API' });
  await setOrganizationMember(db.owner, {
    organization: org.id,
    email: profile.email,
    role: 'owner',
  });
  const workspace = await createWorkspace(db.owner, {
    name: 'Jobs API',
    slug: 'jobs-api',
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
