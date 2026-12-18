import { createHash, randomUUID } from 'node:crypto';
import { checkJobPlan } from '@retainer/runner/job';
import { RetainerClient } from '@retainer/sdk';
import type {
  JobBulkReviewLink,
  JobBulkStartReceipt,
  JobDraftCard,
  JobPlan,
  JobPlanVersion,
  JobRunnerArtifact,
  JobStartReceipt,
  PreparedJob,
} from '@retainer/shared';
import { beforeAll, expect, it } from 'vitest';
import { createJobsApi } from '../../src/api/routes/jobs-service.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { inWorkspace } from '../../src/db/tx.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { Jobs } from '../../src/jobs/service.js';
import { guideText } from '../../src/mcp/guides.js';
import { applyTemplate } from '../../src/templates/apply.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../../src/workspaces/organizations.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { ORIGIN, startAccountsApp } from '../helpers/accounts.js';
import { RUNTIME_SECRET } from '../helpers/agent.js';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();
const schema = {
  type: 'object',
  properties: { parameter: { type: 'string' } },
  additionalProperties: false,
} as const;
const source = `export async function main(_context: JobContext): Promise<JobReport> {
  return { ending: { kind: 'finish', outcome: 'Complete' }, notes: {}, log: 'Complete', changed: true };
}`;
const versionInput = {
  name: 'Finish this job',
  goal: 'Finish this job',
  completionCriteria: 'The job is complete',
  source,
  inputSchema: schema,
  grantCeiling: { records: [], tools: [], model: false },
  intentSteps: {},
  limits: { maxRuns: 1, maxDays: 1, maxSends: 0 },
};

let artifact: JobRunnerArtifact;
beforeAll(async () => {
  const checked = await checkJobPlan(
    source,
    { objects: [], tools: [], model: false, input: schema },
    AbortSignal.timeout(15_000),
  );
  expect(checked.problems).toEqual([]);
  if (!checked.artifact) throw new Error('missing compiled fixture');
  artifact = checked.artifact;
});

it('compiles the source example shown by the Jobs guide against the sandbox SDK', async () => {
  const example = guideText('jobs').split('```ts\n')[1]?.split('\n```')[0];
  if (!example) throw new Error('expected a TypeScript example in the Jobs guide');
  const checked = await checkJobPlan(
    example,
    {
      objects: [{ schema: { name: 'task', isEvent: false, fields: [] }, get: true, query: true }],
      tools: [],
      model: false,
      input: schema,
    },
    AbortSignal.timeout(15_000),
  );
  expect(checked.problems).toEqual([]);
  expect(checked.artifact).toBeDefined();
});

it('exposes Jobs plan controls and browser-held bulk approval through REST and the SDK', async () => {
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
  const client = new RetainerClient({
    baseUrl: ORIGIN,
    workspace: workspace.id,
    fetch: async (input, init) => {
      const request = new Request(input, init);
      request.headers.set('cookie', person.cookie);
      request.headers.set('origin', ORIGIN);
      return app.api.request(request);
    },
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
    grantCeiling: {
      ...versionInput.grantCeiling,
      triggerMember: { userId: person.userId, accounts: [] },
    },
    recordAction: { objectTypeId: object.object_type_id, label: 'Run this job' },
  });
  expect(drafted.status).toBe(202);
  const version = (await drafted.json()) as JobPlanVersion;
  await service.recordValidation(workspace.id, plan.id, version.id, {
    status: 'valid',
    sourceDigest: artifact.sourceDigest,
    sdkVersion: '2',
    artifact,
  });
  const details = await client.jobPlan(plan.id);
  expect(details.canEdit).toBe(true);
  const checkedVersion = details.versions.find(({ id }) => id === version.id);
  if (!checkedVersion) throw new Error('missing version');
  await client.consentJobPlanVersion(plan.id, version.id, checkedVersion.approvalDigest);
  expect(
    (await req(`${path}/versions/${version.id}/approve`, { expectedActiveVersionId: null })).status,
  ).toBe(200);
  expect((await client.jobRecordActions(object.object_type_id)).items).toMatchObject([
    { planId: plan.id, versionId: version.id },
  ]);

  const preview = await client.previewJob(plan.id, version.id, { input: {} });
  expect(await client.jobPreview(plan.id, version.id, preview.id)).toMatchObject({
    status: 'queued',
  });
  await client.createJobTrigger(plan.id, {
    expectedVersionId: version.id,
    mode: 'start',
    source: { kind: 'schedule', cron: '0 9 * * *' },
  });
  const runNow = () =>
    client.runJobScheduleNow(plan.id, { expectedVersionId: version.id, input: {} }, 'now');
  expect((await client.pauseJobPlan(plan.id, version.id)).status).toBe('paused');
  await expect(runNow()).rejects.toMatchObject({ status: 409 });
  expect((await client.resumeJobPlan(plan.id, version.id)).status).toBe('active');
  const [first, retried] = await Promise.all([runNow(), runNow()]);
  expect(first).toEqual(retried);
  const otherProfile = {
    name: 'Schedule admin',
    email: 'second-admin@example.test',
    sub: 'demo-jobs-schedule-admin',
  };
  const other = await app.signIn(otherProfile);
  await setOrganizationMember(db.owner, {
    organization: organization.id,
    email: otherProfile.email,
    role: 'member',
  });
  await setWorkspaceMember(db.owner, {
    workspace: workspace.id,
    email: otherProfile.email,
    role: 'admin',
  });
  const scheduleInput = { expectedVersionId: version.id, input: { parameter: 'manual input' } };
  const runAsOtherAdmin = (input: Record<string, string>) =>
    app.api.request(`${ORIGIN}${path}/run-now`, {
      method: 'POST',
      headers: {
        cookie: other.cookie,
        origin: ORIGIN,
        'x-retainer-client': 'web',
        'x-retainer-workspace': workspace.id,
        'idempotency-key': 'other-admin',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ expectedVersionId: version.id, input }),
    });
  expect((await runAsOtherAdmin(scheduleInput.input)).status).toBe(403);
  expect(await db.owner`select id from jobs where plan_id=${plan.id}`).toHaveLength(1);
  expect((await runAsOtherAdmin({})).status).toBe(202);
  expect(
    (await client.runJobScheduleNow(plan.id, scheduleInput, 'consenting-admin')).jobId,
  ).toEqual(expect.any(String));

  const input = { expectedVersionId: version.id, recordIds: [record.id], input: {} };
  const staged = await req(`${path}/jobs/bulk-reviews`, input);
  expect(staged.status).toBe(201);
  const link = (await staged.json()) as JobBulkReviewLink;
  expect(link.path).toBe(
    `/app/w/${workspace.slug}/jobs/plans/${plan.id}?bulkReview=${link.reviewId}`,
  );
  const reviewPath = `${path}/jobs/bulk-reviews/${link.reviewId}`;
  const review = await client.jobBulkReview(plan.id, link.reviewId);
  expect(review).toMatchObject({ status: 'pending', input });
  const summary = await client.prepareJobBulkStart(plan.id, review.input);
  expect(summary).toMatchObject({
    versionId: version.id,
    instructions: source,
    input: {},
    records: [{ id: record.id }],
  });
  const withInput = await client.prepareJobBulkStart(plan.id, {
    ...review.input,
    input: { parameter: 'Added guidance' },
  });
  expect(summary.scopeProof).toMatch(/^[0-9a-f]{64}$/);
  expect(withInput.scopeProof).toBe(summary.scopeProof);
  expect(withInput.approvalProof).not.toBe(summary.approvalProof);
  expect((await req(`${reviewPath}/confirm`, { approvalProof: 'f'.repeat(64) })).status).toBe(409);
  const confirmed = await req(`${reviewPath}/confirm`, { approvalProof: summary.approvalProof });
  expect(confirmed.status).toBe(202);
  const receipt = (await confirmed.json()) as JobBulkStartReceipt;
  expect(receipt.items).toEqual([
    { recordId: record.id, jobId: expect.any(String), receiptId: expect.any(String) },
  ]);
  expect(await client.confirmJobBulkReview(plan.id, link.reviewId, summary.approvalProof)).toEqual(
    receipt,
  );
  expect(await (await req(reviewPath)).json()).toMatchObject({ status: 'confirmed', receipt });
  await expect(client.declineJobBulkReview(plan.id, link.reviewId)).rejects.toMatchObject({
    status: 409,
  });

  const second = (await (
    await req(`${path}/jobs/bulk-reviews`, input)
  ).json()) as JobBulkReviewLink;
  const started = await db.owner`select id from jobs where plan_id=${plan.id}`;
  await client.declineJobBulkReview(plan.id, second.reviewId);
  await client.declineJobBulkReview(plan.id, second.reviewId);
  expect(await client.jobBulkReview(plan.id, second.reviewId)).toMatchObject({ status: 'expired' });
  const refused = await req(`${path}/jobs/bulk-reviews/${second.reviewId}/confirm`, {
    approvalProof: summary.approvalProof,
  });
  expect(refused.status).toBe(410);
  expect(await db.owner`select id from jobs where plan_id=${plan.id}`).toHaveLength(started.length);
});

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

it('keeps an older pinned chat card and its credential-bound Start receipts', async () => {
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
  await db.owner`update agent_sessions set tools=(
    select jsonb_agg(tool order by position) from jsonb_array_elements(tools) with ordinality as t(tool,position)
    where tool->>'name' not in ('list_job_plans','get_job_plan','get_job_plan_for_edit','preview_job_plan','get_job_preview')
  ) where id=${chat.id}`;
  const token = await request(`/v1/agent/chats/${chat.id}/token`, { body: {} });
  expect(token.status).toBe(200);
  const stream = (await token.json()) as { token: string };
  const claimed = await agent(`/v1/agent/runtime/sessions/${chat.id}/claim`, RUNTIME_SECRET, {
    streamToken: stream.token,
  });
  expect(claimed.status).toBe(200);
  const { turnToken, session } = (await claimed.json()) as {
    turnToken: string;
    session: { tools: { name: string }[] };
  };
  expect(session.tools.map(({ name }) => name)).toEqual(
    expect.arrayContaining([
      'prepare_job',
      'get_job_draft_status',
      'list_job_record_actions',
      'prepare_job_bulk_start',
    ]),
  );
  const callTool = async (name: string, input: unknown) =>
    (
      await agent(`/v1/agent/runtime/sessions/${chat.id}/tools/${name}`, turnToken, {
        toolCallId: randomUUID(),
        input,
      })
    ).json();
  const status = (planId: string, versionId: string) =>
    callTool('get_job_draft_status', { planId, versionId });

  const invalidSource =
    'async function main(context) { return retainer.records.get("person", context.input.id); }';
  const bad = (await callTool('prepare_job', {
    kind: 'shared',
    version: { ...versionInput, source: invalidSource },
  })) as { ok: boolean; output: JobDraftCard };
  expect(bad.ok).toBe(true);
  if (bad.output.kind !== 'job_plan') throw new Error('expected a shared draft');
  const { planId: badPlanId, versionId: badVersionId } = bad.output;
  const badStatus = () => status(badPlanId, badVersionId);
  expect(await badStatus()).toEqual({
    ok: true,
    output: { status: 'pending' },
  });
  const checked = await checkJobPlan(
    invalidSource,
    { objects: [], tools: [], model: false, input: schema },
    AbortSignal.timeout(15_000),
  );
  expect(checked.artifact).toBeUndefined();
  expect(checked.problems.map(({ message }) => message)).toEqual(
    expect.arrayContaining([expect.stringContaining('export a function named main')]),
  );
  await service.recordValidation(workspace.id, badPlanId, badVersionId, {
    status: 'invalid',
    sourceDigest: createHash('sha256').update(invalidSource).digest('hex'),
    sdkVersion: '2',
    problems: checked.problems,
  });
  expect(await badStatus()).toEqual({
    ok: true,
    output: { status: 'invalid', problems: checked.problems },
  });
  expect(
    (await request(`/v1/job-plans/${badPlanId}/versions/${badVersionId}/withdraw`, { body: {} }))
      .status,
  ).toBe(200);
  expect(await badStatus()).toEqual({
    ok: true,
    output: { status: 'withdrawn' },
  });
  expect((await request(`/v1/job-plans/${badPlanId}/archive`, { body: {} })).status).toBe(200);
  expect(await badStatus()).toEqual({
    ok: true,
    output: { status: 'archived' },
  });

  const humanPlan = await request('/v1/job-plans', { body: { kind: 'shared' } });
  const { id: humanPlanId } = (await humanPlan.json()) as JobPlan;
  const humanVersion = await request(`/v1/job-plans/${humanPlanId}/versions`, {
    body: versionInput,
  });
  const { id: humanVersionId } = (await humanVersion.json()) as JobPlanVersion;
  expect(await status(humanPlanId, humanVersionId)).toMatchObject({
    ok: false,
    error: { code: 'not_found' },
  });

  const answer = (await callTool('prepare_job', {
    kind: 'one_off',
    input: {},
    version: versionInput,
  })) as { ok?: boolean; output?: JobDraftCard };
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

  await service.recordValidation(workspace.id, planId, start.expectedVersionId, {
    status: 'valid',
    sourceDigest: artifact.sourceDigest,
    sdkVersion: '2',
    artifact,
  });

  expect(await status(planId, start.expectedVersionId)).toEqual({
    ok: true,
    output: { status: 'valid' },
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
      sdkVersion: '2',
      artifact: {
        sdkVersion: 2,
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
