import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { JOB_SDK_VERSION, type JobBulkReviewLink, type PreparedJobBatch } from '@retainer/shared';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createJobsApi } from '../../src/api/routes/jobs-service.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { Jobs } from '../../src/jobs/service.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../../src/workspaces/organizations.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { ORIGIN, startAccountsApp } from '../helpers/accounts.js';
import { callTool } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { testRunTokens } from '../helpers/model.js';
import { connect, fetchClientMetadata } from '../helpers/oauth.js';

const db = useTestDatabase();

async function setup() {
  const sql = db.connect({ role: RUNTIME_ROLE });
  const catalog = new ExtensionCatalog().runtime;
  const service = new Jobs(sql, { catalog, approvalSecret: 'job-surfaces-test-approval' });
  const { tokens: runTokens } = await testRunTokens();
  const app = startAccountsApp(db, {
    fetchClientMetadata,
    runTokens,
    mail: true,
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
    template: 'sales',
  });
  return { app, person, workspace, service, org };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

async function cliHeaders({ app, person, workspace }: Fixture) {
  const login = await connect(app.accounts, {
    cookie: person.cookie,
    clientId: 'retainer-cli',
    redirectUri: 'http://127.0.0.1:58374/callback',
    scope: 'read offline_access',
    resource: `${ORIGIN}/cli`,
    state: `${randomBytes(32).toString('base64url')}.VGVzdCBNYWM`,
  });
  return {
    authorization: `Bearer ${login.access_token}`,
    'x-retainer-workspace': workspace.id,
  };
}

async function connectMcp({ app, workspace }: Fixture, cookie: string, scope?: string) {
  const tokens = await connect(app.accounts, {
    cookie,
    workspaceId: workspace.id,
    ...(scope ? { scope } : {}),
  });
  const client = new Client({ name: 'jobs-test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
      fetch: (url, init) => Promise.resolve(app.api.request(url.toString(), init)),
      requestInit: { headers: { authorization: `Bearer ${tokens.access_token}` } },
    }),
  );
  return client;
}

async function connectOtherMcp(fixture: Fixture) {
  const email = `jobs-surfaces-${randomUUID()}@example.test`;
  const person = await fixture.app.signIn({ email });
  await setOrganizationMember(db.owner, { organization: fixture.org.id, email, role: 'member' });
  await setWorkspaceMember(db.owner, { workspace: fixture.workspace.id, email, role: 'editor' });
  return connectMcp(fixture, person.cookie, 'read');
}

let cliFixture: Fixture;
let cli: Awaited<ReturnType<typeof cliHeaders>>;
let mcpFixture: Fixture;
let client: Client;
let other: Client;
let stagingCli: Awaited<ReturnType<typeof cliHeaders>>;

beforeAll(async () => {
  [cliFixture, mcpFixture] = await Promise.all([setup(), setup()]);
  [cli, client, other, stagingCli] = await Promise.all([
    cliHeaders(cliFixture),
    connectMcp(mcpFixture, mcpFixture.person.cookie),
    connectOtherMcp(mcpFixture),
    cliHeaders(mcpFixture),
  ]);
});

afterAll(async () => {
  await Promise.all([client?.close(), other?.close()]);
});

it('requires elevation for CLI previews and keeps approval and Start in the browser', async () => {
  const { app, person, workspace } = cliFixture;
  const headers = cli;
  const prepared = await app.v1('/v1/job-plans', {
    method: 'POST',
    cookie: person.cookie,
    workspace: workspace.id,
    body: { kind: 'one_off' },
  });
  expect(prepared.status).toBe(201);
  const { id } = (await prepared.json()) as { id: string };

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
  const version = await app.v1(`/v1/job-plans/${id}/versions`, {
    method: 'POST',
    cookie: person.cookie,
    workspace: workspace.id,
    body: {
      name: 'Preview the CLI test',
      goal: 'Preview the CLI test',
      completionCriteria: 'A preview is queued',
      source: 'export async function main() {}',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      grantCeiling: { records: [], tools: [], model: false },
      intentSteps: {},
      limits: { maxRuns: 1, maxDays: 1, maxSends: 0 },
    },
  });
  expect(version.status, await version.clone().text()).toBe(202);
  const { id: versionId } = (await version.json()) as { id: string };
  const previewPath = `${ORIGIN}/v1/job-plans/${id}/versions/${versionId}/preview`;
  const preview = () =>
    app.api.request(previewPath, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ input: {} }),
    });
  expect(await (await preview()).json()).toMatchObject({
    error: { code: 'elevation_required' },
  });
  const elevation = await app.accounts.request(`${ORIGIN}/account/cli/approvals`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ workspaceId: workspace.id }),
  });
  expect(elevation.status).toBe(201);
  const { id: elevationId } = (await elevation.json()) as { id: string };
  const decision = await app.account(`/account/cli/approvals/${elevationId}/decide`, {
    method: 'POST',
    cookie: person.cookie,
    body: { allow: true },
  });
  expect(decision.status).toBe(200);

  const queued = await preview();
  expect(queued.status, await queued.clone().text()).toBe(202);
  const { id: previewId } = (await queued.json()) as { id: string };
  const report = await app.api.request(`${previewPath}/${previewId}`, { headers });
  expect(report.status).toBe(200);
  expect(await report.json()).toMatchObject({ id: previewId, status: 'queued' });

  for (const path of [
    `/v1/job-plans/${id}/versions/${versionId}/approve`,
    `/v1/job-plans/${id}/jobs`,
  ]) {
    const denied = await app.api.request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(denied.status).toBe(403);
  }
});

async function prepareSharedPlan(objectTypeId?: string) {
  const source = `export async function main() {
    return { ending: { kind: 'finish', outcome: 'Done' }, notes: {}, log: '', changed: true };
  }`;
  const inputSchema = { type: 'object', properties: {}, additionalProperties: false } as const;
  const draft = await callTool<{ planId: string; versionId: string; draftId: string }>(
    client,
    'prepare_job',
    {
      kind: 'shared',
      version: {
        name: 'Review a shared Jobs plan',
        goal: 'Review a shared Jobs plan',
        completionCriteria: 'The job ends',
        source,
        inputSchema,
        grantCeiling: { records: [], tools: [], model: false },
        ...(objectTypeId ? { recordAction: { objectTypeId, label: 'Follow up' } } : {}),
        intentSteps: {},
        limits: { maxRuns: 1, maxDays: 1, maxSends: 0 },
      },
    },
  );
  expect(draft.isError, JSON.stringify(draft.body)).toBe(false);
  return { ...draft.body, source };
}

async function validateSharedPlan({
  planId,
  versionId,
  source,
}: Awaited<ReturnType<typeof prepareSharedPlan>>) {
  const { workspace, service } = mcpFixture;
  // Seed the checked artifact. Runtime tests exercise the compiler.
  const digest = createHash('sha256').update(source).digest('hex');
  await service.recordValidation(workspace.id, planId, versionId, {
    status: 'valid',
    sourceDigest: digest,
    sdkVersion: String(JOB_SDK_VERSION),
    artifact: {
      sdkVersion: JOB_SDK_VERSION,
      sourceDigest: digest,
      compiledDigest: digest,
      sdkDigest: 'a'.repeat(64),
      javascript: source,
    },
  });
}

async function approveSharedPlan({
  planId,
  versionId,
}: Awaited<ReturnType<typeof prepareSharedPlan>>) {
  const { app, person, workspace } = mcpFixture;
  const approved = await app.v1(`/v1/job-plans/${planId}/versions/${versionId}/approve`, {
    method: 'POST',
    cookie: person.cookie,
    workspace: workspace.id,
    body: { expectedActiveVersionId: null },
  });
  expect(approved.status, await approved.text()).toBe(200);
}

it('limits OAuth MCP previews to an own draft or an approved shared version and its requester', async () => {
  const draft = await prepareSharedPlan();
  const { planId, versionId } = draft;
  const sample = { planId, versionId, input: {} };
  expect(await callTool(client, 'preview_job_plan', sample)).toMatchObject({
    isError: true,
    body: { error: { code: 'job_version_unvalidated' } },
  });
  await validateSharedPlan(draft);
  const ownDraft = await callTool<{ id: string }>(client, 'preview_job_plan', sample);
  expect(ownDraft, JSON.stringify(ownDraft.body)).toMatchObject({
    isError: false,
    body: { planId, versionId, id: expect.any(String), status: 'queued' },
  });
  const ownDraftReport = { planId, versionId, previewId: ownDraft.body.id };
  expect(await callTool(client, 'get_job_preview', ownDraftReport)).toMatchObject({
    isError: false,
    body: { id: ownDraft.body.id, status: 'queued' },
  });
  expect(await callTool(other, 'preview_job_plan', sample)).toMatchObject({
    isError: true,
    body: { error: { code: 'not_found' } },
  });
  await approveSharedPlan(draft);
  const preview = await callTool<{ id: string }>(other, 'preview_job_plan', sample);
  expect(preview, JSON.stringify(preview.body)).toMatchObject({
    isError: false,
    body: { planId, versionId, id: expect.any(String), status: 'queued' },
  });
  expect(
    await callTool(other, 'get_job_preview', { planId, versionId, previewId: preview.body.id }),
  ).toMatchObject({ isError: false, body: { id: preview.body.id, status: 'queued' } });
  expect(await callTool(other, 'get_job_preview', ownDraftReport)).toMatchObject({
    isError: true,
    body: { error: { code: 'not_found' } },
  });

  const { app, person, workspace } = mcpFixture;
  const withdrawn = await app.v1(`/v1/job-plans/${planId}/versions/${versionId}/withdraw`, {
    method: 'POST',
    cookie: person.cookie,
    workspace: workspace.id,
  });
  expect(withdrawn.status, await withdrawn.text()).toBe(200);
  expect(
    await callTool(other, 'get_job_preview', { planId, versionId, previewId: preview.body.id }),
  ).toMatchObject({ isError: true, body: { error: { code: 'not_found' } } });
});

it('stages a bulk Start through the CLI for signed-in browser confirmation', async () => {
  const { app, person, workspace } = mcpFixture;
  const [object] = await db.owner<{ id: string }[]>`
    select id from object_types where workspace_id=${workspace.id} and name_singular='deal'`;
  if (!object) throw new Error('missing Deal type from the sales template');

  const draft = await prepareSharedPlan(object.id);
  const { planId, versionId } = draft;
  await validateSharedPlan(draft);
  await approveSharedPlan(draft);
  const record = await app.v1('/v1/objects/deal/records', {
    method: 'POST',
    cookie: person.cookie,
    workspace: workspace.id,
    body: { values: { name: 'Bulk review fixture', stage: 'proposal' } },
  });
  expect(record.status, await record.clone().text()).toBe(201);
  const { id: recordId } = (await record.json()) as { id: string };
  const planJobs = `/v1/job-plans/${planId}/jobs`;
  const reviewEndpoint = `${planJobs}/bulk-reviews`;
  const selection = { expectedVersionId: versionId, recordIds: [recordId], input: {} };

  const headers = {
    ...stagingCli,
    'content-type': 'application/json',
  };
  // A CLI admin reads how a shared plan's jobs are doing (jobs-upgrade §14).
  for (const read of ['stats', 'sweeps']) {
    const response = await app.api.request(`${ORIGIN}/v1/job-plans/${planId}/${read}`, { headers });
    expect(response.status, await response.clone().text()).toBe(200);
  }
  const staged = await app.api.request(`${ORIGIN}${reviewEndpoint}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(selection),
  });
  expect(staged.status, await staged.clone().text()).toBe(201);
  const cliReview = (await staged.json()) as JobBulkReviewLink;
  expect(cliReview).toMatchObject({ planId, versionId, reviewId: expect.any(String) });
  expect(cliReview.path).toBe(
    `/app/w/${workspace.slug}/jobs/plans/${planId}?bulkReview=${cliReview.reviewId}`,
  );
  expect(cliReview).not.toHaveProperty('approvalProof');
  const cliRead = await app.api.request(`${ORIGIN}${reviewEndpoint}/${cliReview.reviewId}`, {
    headers,
  });
  expect(cliRead.status).toBe(403);

  const confirmation = await app.api.request(
    `${ORIGIN}${reviewEndpoint}/${cliReview.reviewId}/confirm`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ approvalProof: 'a'.repeat(64) }),
    },
  );
  expect(confirmation.status).toBe(403);

  const browser = { cookie: person.cookie, workspace: workspace.id };
  const jobs = await app.v1(`/v1/jobs?planId=${planId}`, browser);
  expect(jobs.status).toBe(200);
  expect(await jobs.json()).toMatchObject({ items: [] });
  const reading = await app.v1(`${reviewEndpoint}/${cliReview.reviewId}`, browser);
  expect(reading.status).toBe(200);
  expect(await reading.json()).toMatchObject({ input: selection, status: 'pending' });
  const prepared = await app.v1(`${planJobs}/bulk-prepare`, {
    ...browser,
    method: 'POST',
    body: selection,
  });
  expect(prepared.status, await prepared.clone().text()).toBe(200);
  const { approvalProof } = (await prepared.json()) as PreparedJobBatch;
  const confirmed = await app.v1(`${reviewEndpoint}/${cliReview.reviewId}/confirm`, {
    ...browser,
    method: 'POST',
    body: { approvalProof },
  });
  expect(confirmed.status, await confirmed.clone().text()).toBe(202);
  expect(await confirmed.json()).toMatchObject({
    items: [{ jobId: expect.any(String), recordId }],
  });
});

it('requires browser publication and starts reviewed records once through an unattended window', async () => {
  const { app, person, workspace } = mcpFixture;
  const headers = { ...(await cliHeaders(mcpFixture)), 'content-type': 'application/json' };
  const req = (path: string, body: object = {}) =>
    app.api.request(ORIGIN + path, { method: 'POST', headers, body: JSON.stringify(body) });
  const start = await app.accounts.request(ORIGIN + '/account/cli/approvals', {
    method: 'POST',
    headers,
    body: JSON.stringify({ workspaceId: workspace.id, unattended: true, reason: 'Run follow-ups' }),
  });
  expect(start.status, await start.clone().text()).toBe(201);
  const { id } = (await start.json()) as { id: string };
  await db.owner.begin(async (tx) => {
    await tx`update cli_approvals set status='approved',decided_at=now(),decided_by=${person.userId},expires_at=now()+interval '2 hours' where id=${id}`;
    await tx`insert into cli_windows(approval_id,recipient,origin) select ${id},email,${ORIGIN} from users where id=${person.userId}`;
  });
  const [object] = await db.owner<
    { id: string }[]
  >`select id from object_types where workspace_id=${workspace.id} and name_singular='deal'`;
  if (!object) throw new Error('missing Deal');
  const draft = await prepareSharedPlan(object.id);
  const plan = `/v1/job-plans/${draft.planId}`;
  const approve = () =>
    req(plan + `/versions/${draft.versionId}/approve`, { expectedActiveVersionId: null });
  expect((await approve()).ok).toBe(false);
  await validateSharedPlan(draft);
  expect((await approve()).status).toBe(403);
  expect(await db.owner`select active_version_id from job_plans where id=${draft.planId}`).toEqual([
    { active_version_id: null },
  ]);
  const published = await app.v1(`/v1/job-drafts/${draft.draftId}/publish`, {
    method: 'POST',
    cookie: person.cookie,
    workspace: workspace.id,
    body: {},
  });
  expect(published.status, await published.clone().text()).toBe(200);
  const record = await app.v1('/v1/objects/deal/records', {
    method: 'POST',
    cookie: person.cookie,
    workspace: workspace.id,
    body: { values: { name: 'Selected deal', stage: 'proposal' } },
  });
  const { id: recordId } = (await record.json()) as { id: string };
  const staged = await req(plan + '/jobs/bulk-reviews', {
    expectedVersionId: draft.versionId,
    recordIds: [recordId],
    input: {},
  });
  expect(staged.status, await staged.clone().text()).toBe(201);
  const { reviewId } = (await staged.json()) as JobBulkReviewLink;
  const run = () => req(plan + `/jobs/bulk-reviews/${reviewId}/start`);
  const started = await Promise.all([run(), run()]);
  for (const r of started) expect(r.status, await r.clone().text()).toBe(202);
  expect(await started[0]?.json()).toEqual(await started[1]?.json());
  expect(
    await db.owner`select kind from cli_notices where window_id=${id} order by created_at`,
  ).toEqual([{ kind: 'Started jobs' }]);
  expect(
    await db.owner`select approved_by->>'via' as via from job_plan_versions where id=${draft.versionId}`,
  ).toEqual([{ via: null }]);
});
