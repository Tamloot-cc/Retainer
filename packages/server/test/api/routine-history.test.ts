import { randomUUID } from 'node:crypto';
import { generateKeyPair } from 'jose';
import { expect, it } from 'vitest';
import { RunTokens } from '../../src/extension-runtime/tokens.js';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();

it('keeps routine history readable without a runner and queues a stored answer on its legacy version', async () => {
  const actor = { type: 'user', id: 'legacy-operator', name: 'Operator' } as const;
  const app = startTestApp(db);
  const { workspace, keys } = await app.setupWorkspace(
    { name: 'Legacy History' },
    { operator: { actor, scopes: ['admin'] }, reader: { actor, scopes: ['read'] } },
  );
  const other = await app.setupWorkspace(
    { name: 'Another Workspace' },
    { reader: { actor, scopes: ['read'] } },
  );
  const record = await app.request<{ id: string }>('/v1/objects/company/records', {
    key: keys.operator,
    body: { values: { name: 'Existing Company' } },
  });
  expect(record.status).toBe(201);
  const { id: recordId } = record.body;
  const routineId = randomUUID();
  const sourceId = randomUUID();
  const versionId = randomUUID();
  const runId = randomUUID();
  const enrollmentId = randomUUID();
  const questionId = randomUUID();
  const manifest = {
    when: { kind: 'enrollment', object: 'company', events: ['conversation'] },
    uses: { tools: [], model: false },
  };
  const versionCode = 'export async function main() {}';
  await db.owner.begin(async (tx) => {
    await tx`insert into routines(id,workspace_id,name,description,status,active_version_id,created_by)
      values(${routineId},${workspace.id},'Original routine','Keep its approved history.','active',${versionId},${tx.json(actor)})`;
    await tx`insert into routine_sources(id,workspace_id,hash,manifest,code)
      values(${sourceId},${workspace.id},${'a'.repeat(64)},${tx.json(manifest)},${versionCode})`;
    await tx`insert into routine_versions(id,workspace_id,routine_id,source_id,number,state,summary,
      report,types_fingerprint,built_by,approved_by,approved_at)
      values(${versionId},${workspace.id},${routineId},${sourceId},1,'approved','Original approved version',
      '{}','legacy-types',${tx.json(actor)},${tx.json(actor)},clock_timestamp())`;
    await tx`insert into routine_enrollments(id,workspace_id,routine_id,record_id,status,input,limits,
      feed_position,expires_at,started_by)
      values(${enrollmentId},${workspace.id},${routineId},${recordId},'asking','{}','{"runs":10}',
      0,clock_timestamp()+interval '1 day',${tx.json(actor)})`;
    await tx`insert into routine_runs(id,workspace_id,routine_id,version_id,source_id,mode,trigger_kind,status)
      values(${runId},${workspace.id},${routineId},${versionId},${sourceId},'run','manual','queued')`;
    await tx`insert into agent_requests(id,workspace_id,enrollment_id,record_id,recipient,question)
      values(${questionId},${workspace.id},${enrollmentId},${recordId},${tx.json(actor)},'Continue the existing enrollment?')`;
  });

  const details = await app.request(`/v1/routines/${routineId}`, { key: keys.reader });
  expect(details.status).toBe(200);
  expect(details.body).toMatchObject({
    versions: [{ id: versionId, code: versionCode }],
    runs: [{ id: runId, status: 'queued' }],
  });
  expect(
    await app.request(`/v1/routines/${routineId}/runs/${runId}`, { key: keys.reader }),
  ).toMatchObject({
    status: 200,
    body: { versionId, status: 'queued' },
  });
  expect(await app.request(`/v1/enrollments/${enrollmentId}`, { key: keys.reader })).toMatchObject({
    status: 200,
    body: { status: 'asking', record: { id: recordId, label: 'Existing Company' } },
  });
  expect(await app.request(`/v1/routines/${routineId}`, { key: other.keys.reader })).toMatchObject({
    status: 404,
  });
  expect(await app.request('/v1/review', { key: keys.reader })).toMatchObject({
    status: 200,
    body: { agentQuestions: [{ id: questionId }] },
  });

  expect(
    (await app.request('/v1/routines/buttons?object=company', { key: keys.reader })).status,
  ).toBe(404);
  const start = `/v1/routines/${routineId}/run`;
  const answer = `/v1/review/requests/${questionId}/answer`;
  expect(
    (await app.request(start, { key: keys.operator, body: { recordIds: [recordId] } })).status,
  ).toBe(404);
  expect(
    (await app.request(answer, { key: keys.operator, body: { text: 'Continue' } })).status,
  ).toBe(404);
  expect(await db.owner`select status,version_id from routine_runs where id=${runId}`).toEqual([
    { status: 'queued', version_id: versionId },
  ]);
  expect(await db.owner`select closed_at from agent_requests where id=${questionId}`).toEqual([
    { closed_at: null },
  ]);

  const pair = await generateKeyPair('EdDSA');
  const legacy = startTestApp(db, {
    routines: { available: true },
    runTokens: new RunTokens({
      issuer: 'https://retainer.test',
      keyId: 'legacy-history',
      signingKey: pair.privateKey,
      verificationKey: pair.publicKey,
    }),
  });
  expect((await legacy.request('/v1/routines/capabilities', { key: keys.reader })).status).toBe(
    200,
  );
  expect(
    await legacy.request(answer, { key: keys.operator, body: { text: 'Continue' } }),
  ).toMatchObject({
    status: 200,
    body: { id: questionId, status: 'answered' },
  });
  expect(
    await db.owner`select status,version_id,record_id from routine_runs where enrollment_id=${enrollmentId}`,
  ).toEqual([{ status: 'queued', version_id: versionId, record_id: recordId }]);
  expect(await db.owner`select answer from agent_requests where id=${questionId}`).toMatchObject([
    { answer: { text: 'Continue' } },
  ]);
});
