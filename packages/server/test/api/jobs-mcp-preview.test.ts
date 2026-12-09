import { randomUUID } from 'node:crypto';
import type { JobPreviewEvidence } from '@retainer/shared';
import { expect, it } from 'vitest';
import { createJobsApi } from '../../src/api/routes/jobs-service.js';
import { lookupOAuthToken, oauthSettings } from '../../src/auth/oauth-token.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { processJobPreview } from '../../src/jobs/previews.js';
import { Jobs } from '../../src/jobs/service.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../../src/workspaces/organizations.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { ORIGIN, startAccountsApp } from '../helpers/accounts.js';
import { useTestDatabase } from '../helpers/db.js';
import { connect, fetchClientMetadata } from '../helpers/oauth.js';

const db = useTestDatabase();
const version = {
  goal: 'Review a shared Jobs draft',
  completionCriteria: 'The job ends',
  source: `export async function main(): Promise<JobReport> {
    return { ending: { kind: 'finish', outcome: 'Done' }, notes: {}, log: '', changed: false };
  }`,
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  grantCeiling: { records: [], tools: [], model: false },
  intentSteps: {},
  limits: { maxRuns: 1, maxDays: 1, maxSends: 0 },
};

it('allows MCP previews only for a live OAuth connection with access to the exact version', async () => {
  const sql = db.connect({ role: RUNTIME_ROLE });
  const catalog = new ExtensionCatalog().runtime;
  const service = new Jobs(sql, { catalog, approvalSecret: 'job-preview-test-secret' });
  const api = createJobsApi(sql, service, { catalog, model: false, agent: false });
  const app = startAccountsApp(db, { fetchClientMetadata, jobs: api });
  const org = await createOrganization(db.owner, { name: 'Jobs preview' });
  const workspace = await createWorkspace(db.owner, {
    name: 'Jobs preview',
    slug: `jobs-preview-${randomUUID().slice(0, 8)}`,
    organization: org.id,
  });
  async function connectMember(role: 'admin' | 'editor') {
    const email = `${randomUUID()}@example.test`;
    const member = await app.signIn({ email });
    await setOrganizationMember(db.owner, { organization: org.id, email, role: 'member' });
    await setWorkspaceMember(db.owner, { workspace: workspace.id, email, role });
    const token = await connect(app.accounts, {
      cookie: member.cookie,
      workspaceId: workspace.id,
      scope: 'read',
    });
    const caller = await lookupOAuthToken(sql, token.access_token, oauthSettings(ORIGIN));
    return { caller, member };
  }
  const { caller, member } = await connectMember('editor');
  const { caller: other, member: admin } = await connectMember('admin');
  const draft = await service.proposeDraft(caller, 'mcp', { kind: 'shared', version }, version);
  if (draft.kind !== 'job_plan') throw new Error('expected a shared plan draft');
  const { planId, versionId } = draft;
  await expect(api.preview(caller, planId, versionId, { input: {} })).rejects.toMatchObject({
    status: 403,
  });
  await expect(api.previewMcp(other, planId, versionId, { input: {} })).rejects.toMatchObject({
    status: 404,
  });
  const queued = await api.previewMcp(caller, planId, versionId, { input: {} });
  expect(queued).toMatchObject({ planId, versionId, status: 'queued' });
  expect(queued).not.toHaveProperty('source');
  expect(await api.getMcpPreview(caller, planId, versionId, queued.id)).toEqual(queued);
  const evidence: JobPreviewEvidence = { status: 'complete', ending: 'finish', operations: [] };
  expect(
    await processJobPreview(sql, workspace.id, async (claim) => {
      expect(claim).toMatchObject({ id: queued.id, version: { id: versionId } });
      return { evidence };
    }),
  ).toBe(true);
  expect(await api.getMcpPreview(caller, planId, versionId, queued.id)).toMatchObject({
    status: 'complete',
    evidence,
  });
  await expect(api.getMcpPreview(other, planId, versionId, queued.id)).rejects.toMatchObject({
    status: 404,
  });

  const newVersion = await app.v1(`/v1/job-plans/${planId}/versions`, {
    method: 'POST',
    cookie: admin.cookie,
    workspace: workspace.id,
    body: version,
  });
  expect(newVersion.status, await newVersion.clone().text()).toBe(202);
  const { id: privateVersionId } = (await newVersion.json()) as { id: string };
  await expect(
    api.previewMcp(caller, planId, privateVersionId, { input: {} }),
  ).rejects.toMatchObject({ status: 404 });

  await db.owner`delete from oauth_consents where user_id=${member.userId}`;
  await expect(api.getMcpPreview(caller, planId, versionId, queued.id)).rejects.toMatchObject({
    status: 403,
  });
  await expect(api.previewMcp(caller, planId, versionId, { input: {} })).rejects.toMatchObject({
    status: 403,
  });
});
