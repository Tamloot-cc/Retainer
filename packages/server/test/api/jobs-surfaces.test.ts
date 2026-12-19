import { randomBytes, randomUUID } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { checkJobPlan } from '@retainer/runner/job';
import type {
  InputSchema,
  JobBulkReviewLink,
  JobBulkStartReceipt,
  PreparedJobBatch,
} from '@retainer/shared';
import { expect, it } from 'vitest';
import { createJobsApi } from '../../src/api/routes/jobs-service.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { Jobs } from '../../src/jobs/service.js';
import { createOrganization, setOrganizationMember } from '../../src/workspaces/organizations.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { ORIGIN, startAccountsApp } from '../helpers/accounts.js';
import { callTool } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { connect, fetchClientMetadata } from '../helpers/oauth.js';

const db = useTestDatabase();

async function setup() {
  const sql = db.connect({ role: RUNTIME_ROLE });
  const catalog = new ExtensionCatalog().runtime;
  const service = new Jobs(sql, { catalog, approvalSecret: 'job-surfaces-test-approval' });
  const app = startAccountsApp(db, {
    fetchClientMetadata,
    jobs: createJobsApi(sql, service, { catalog, model: false, agent: false }),
  });
  const email = `jobs-surfaces-${randomUUID()}@example.test`;
  const person = await app.signIn({ email });
  const org = await createOrganization(db.owner, { name: 'Jobs surfaces' });
  await setOrganizationMember(db.owner, { organization: org.id, email, role: 'owner' });
  const workspace = await createWorkspace(db.owner, {
    name: 'Jobs surfaces',
    slug: `jobs-surfaces-${randomUUID().slice(0, 8)}`,
    organization: org.id,
    template: 'starter',
  });
  return { app, person, workspace, service };
}

it('lets the OAuth CLI read Jobs while keeping plan approval in the browser', async () => {
  const { app, person, workspace } = await setup();
  const prepared = await app.v1('/v1/job-plans', {
    method: 'POST',
    cookie: person.cookie,
    workspace: workspace.id,
    body: { kind: 'one_off' },
  });
  expect(prepared.status).toBe(201);
  const { id } = (await prepared.json()) as { id: string };
  const login = await connect(app.accounts, {
    cookie: person.cookie,
    clientId: 'retainer-cli',
    redirectUri: 'http://127.0.0.1:58374/callback',
    scope: 'read offline_access',
    resource: `${ORIGIN}/cli`,
    state: `${randomBytes(32).toString('base64url')}.VGVzdCBNYWM`,
  });
  const headers = {
    authorization: `Bearer ${login.access_token}`,
    'x-retainer-workspace': workspace.id,
  };

  const plans = await app.api.request(`${ORIGIN}/v1/job-plans?limit=1`, { headers });
  expect(plans.status).toBe(200);
  expect(await plans.json()).toMatchObject({ items: [{ id, kind: 'one_off' }] });
  const jobs = await app.api.request(`${ORIGIN}/v1/jobs?planId=${id}`, { headers });
  expect(jobs.status).toBe(200);
  expect(await jobs.json()).toMatchObject({ items: [] });
  const approval = await app.api.request(`${ORIGIN}/v1/job-plans/${id}/versions/${id}/approve`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ expectedActiveVersionId: null }),
  });
  expect(approval.status).toBe(403);
});

it('stages a bulk job review with OAuth while the signed-in browser retains Start', async () => {
  const { app, person, workspace, service } = await setup();
  const tokens = await connect(app.accounts, { cookie: person.cookie, workspaceId: workspace.id });
  const client = new Client({ name: 'jobs-test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
      fetch: (url, init) => Promise.resolve(app.api.request(url.toString(), init)),
      requestInit: { headers: { authorization: `Bearer ${tokens.access_token}` } },
    }),
  );
  try {
    const { tools } = await client.listTools();
    const names = tools.map(({ name }) => name);
    expect(names).toEqual(
      expect.arrayContaining([
        'get_job_capabilities',
        'prepare_job',
        'list_job_plans',
        'get_job_plan',
        'list_job_record_actions',
        'prepare_job_bulk_start',
        'list_jobs',
        'get_job',
        'list_job_runs',
        'list_job_actions',
      ]),
    );
    expect(names).not.toContain('approve_job_plan');
    expect(names).not.toContain('start_job');

    const capabilities = await callTool<{ objects: { id: string; name: string }[] }>(
      client,
      'get_job_capabilities',
      {},
    );
    expect(capabilities.isError, JSON.stringify(capabilities.body)).toBe(false);
    const task = capabilities.body.objects.find(({ name }) => name === 'task');
    if (!task) throw new Error('missing fixture task object');
    const request = (path: string, body?: unknown) =>
      app.v1(path, {
        cookie: person.cookie,
        workspace: workspace.id,
        ...(body === undefined ? {} : { method: 'POST', body }),
      });
    const recordResult = await request('/v1/objects/task/records', {
      values: { title: 'OAuth handoff' },
    });
    expect(recordResult.status).toBe(201);
    const { record } = (await recordResult.json()) as { record: { id: string } };
    expect(
      await callTool(client, 'list_job_record_actions', { objectTypeId: task.id }),
    ).toMatchObject({
      isError: false,
      body: { items: [] },
    });

    const source = `export async function main(): Promise<JobReport> {
      return { ending: { kind: 'finish', outcome: 'Done' }, notes: {}, log: '', changed: true };
    }`;
    const inputSchema = {
      type: 'object',
      properties: { reason: { type: 'string' } },
      required: ['reason'],
      additionalProperties: false,
    } satisfies InputSchema;
    const draft = await callTool<{ planId: string; versionId: string }>(client, 'prepare_job', {
      kind: 'shared',
      version: {
        name: 'Review a shared Jobs plan',
        goal: 'Review a shared Jobs plan',
        completionCriteria: 'The job ends',
        source,
        inputSchema,
        grantCeiling: {
          records: [{ operation: 'records.get', objectTypeId: task.id }],
          tools: [],
          model: false,
        },
        recordAction: { objectTypeId: task.id, label: 'Review the handoff' },
        intentSteps: {},
        limits: { maxRuns: 1, maxDays: 1, maxSends: 0 },
      },
    });
    expect(draft.isError, JSON.stringify(draft.body)).toBe(false);
    const { planId, versionId } = draft.body;
    expect(await callTool(client, 'list_job_plans', { limit: 1 })).toMatchObject({
      isError: false,
      body: { items: [] },
    });
    const { artifact } = await checkJobPlan(
      source,
      { input: inputSchema, objects: [], tools: [], model: false },
      AbortSignal.timeout(10_000),
    );
    if (!artifact) throw new Error('missing compiled fixture');
    await service.recordValidation(workspace.id, planId, versionId, {
      status: 'valid',
      sourceDigest: artifact.sourceDigest,
      sdkVersion: String(artifact.sdkVersion),
      artifact,
    });
    const approved = await app.v1(`/v1/job-plans/${planId}/versions/${versionId}/approve`, {
      method: 'POST',
      cookie: person.cookie,
      workspace: workspace.id,
      body: { expectedActiveVersionId: null },
    });
    expect(approved.status, await approved.text()).toBe(200);
    expect(await callTool(client, 'list_job_plans', { limit: 1 })).toMatchObject({
      isError: false,
      body: { items: [{ id: planId, activeVersionId: versionId }] },
    });
    expect(await callTool(client, 'get_job_plan', { planId })).toMatchObject({
      isError: false,
      body: {
        versions: [
          {
            id: versionId,
            validation: { status: 'valid' },
            access: [
              {
                kind: 'records',
                objectTypeId: task.id,
                actions: ['read'],
                text: expect.any(String),
              },
            ],
          },
        ],
      },
    });
    expect(
      await callTool(client, 'list_job_record_actions', { objectTypeId: task.id }),
    ).toMatchObject({
      isError: false,
      body: { items: [{ planId, versionId, label: 'Review the handoff' }] },
    });

    const input = {
      expectedVersionId: versionId,
      recordIds: [record.id],
      input: { reason: 'Handoff' },
    };
    const staged = await callTool<JobBulkReviewLink>(client, 'prepare_job_bulk_start', {
      planId,
      ...input,
    });
    expect(staged.isError, JSON.stringify(staged.body)).toBe(false);
    const { reviewId, path } = staged.body;
    expect(staged.body).toMatchObject({ planId, versionId });
    expect(path).toBe(`/app/w/${workspace.slug}/jobs/plans/${planId}?bulkReview=${reviewId}`);
    expect(await callTool(client, 'list_jobs', { planId })).toMatchObject({
      isError: false,
      body: { items: [] },
    });

    const reviews = `/v1/job-plans/${planId}/jobs`;
    const review = await request(`${reviews}/bulk-reviews/${reviewId}`);
    expect(review.status).toBe(200);
    expect(await review.json()).toMatchObject({ status: 'pending', input });
    const changed = await request(`${reviews}/bulk-prepare`, {
      ...input,
      input: { reason: 'Changed after review' },
    });
    expect(changed.status).toBe(200);
    const changedProof = ((await changed.json()) as PreparedJobBatch).approvalProof;
    expect(
      (
        await request(`${reviews}/bulk-reviews/${reviewId}/confirm`, {
          approvalProof: changedProof,
        })
      ).status,
    ).toBe(409);
    const prepared = await request(`${reviews}/bulk-prepare`, input);
    expect(prepared.status).toBe(200);
    const { approvalProof } = (await prepared.json()) as PreparedJobBatch;
    const confirmed = await request(`${reviews}/bulk-reviews/${reviewId}/confirm`, {
      approvalProof,
    });
    expect(confirmed.status).toBe(202);
    const { items } = (await confirmed.json()) as JobBulkStartReceipt;
    expect(items).toEqual([
      { jobId: expect.any(String), recordId: record.id, receiptId: expect.any(String) },
    ]);
    const jobId = items[0]?.jobId;
    expect(await callTool(client, 'get_job', { jobId })).toMatchObject({
      isError: false,
      body: { id: jobId, focus: { id: record.id, label: 'OAuth handoff' } },
    });
  } finally {
    await client.close();
  }
});
