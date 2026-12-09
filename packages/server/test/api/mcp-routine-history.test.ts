import { randomUUID } from 'node:crypto';
import type { AgentBriefing } from '@retainer/shared';
import { expect, it } from 'vitest';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { ROUTINE_HISTORY_TOOLS } from '../helpers/routine-history-tools.js';

const db = useTestDatabase();

it('keeps external MCP routine history readable when the runner is absent', async () => {
  const app = startTestApp(db);
  const actor = { type: 'user', id: 'legacy-operator', name: 'Operator' } as const;
  const agent = { type: 'agent', id: 'legacy-reader', name: 'Reader' } as const;
  const { workspace, keys } = await app.setupWorkspace(
    { name: 'Legacy workspace' },
    {
      operator: { actor, scopes: ['admin'] },
      reader: { actor: agent, scopes: ['read'] },
      noRead: { actor: agent, scopes: ['write'] },
    },
  );
  const other = await app.setupWorkspace(
    { name: 'Separate workspace' },
    { reader: { actor: agent, scopes: ['read'] } },
  );
  const record = await app.request<{ id: string }>('/v1/objects/company/records', {
    key: keys.operator,
    body: { values: { name: 'Historical company' } },
  });
  expect(record.status).toBe(201);
  const { id: recordId } = record.body;
  const routineId = randomUUID();
  const versionId = randomUUID();
  const sourceId = randomUUID();
  const enrollmentId = randomUUID();
  const runId = randomUUID();
  const previewId = randomUUID();
  const dryRunId = randomUUID();
  const manifest = {
    when: { kind: 'enrollment', object: 'company' },
    uses: { tools: [], model: false },
  };
  await db.owner.begin(async (tx) => {
    await tx`insert into routines(id,workspace_id,name,description,status,active_version_id,created_by)
      values(${routineId},${workspace.id},'Historical routine','Saved enrollment history.','active',
        ${versionId},${tx.json(actor)})`;
    await tx`insert into routine_sources(id,workspace_id,hash,manifest,code)
      values(${sourceId},${workspace.id},${'a'.repeat(64)},${tx.json(manifest)},'async function main() {}')`;
    await tx`insert into routine_versions(id,workspace_id,routine_id,source_id,number,state,summary,
      report,types_fingerprint,built_by,approved_by,approved_at)
      values(${versionId},${workspace.id},${routineId},${sourceId},1,'approved','Stored version',
        '{}','legacy-types',${tx.json(actor)},${tx.json(actor)},clock_timestamp())`;
    await tx`insert into routine_enrollments(id,workspace_id,routine_id,record_id,status,input,limits,
      feed_position,expires_at,started_by)
      values(${enrollmentId},${workspace.id},${routineId},${recordId},'finished','{}','{"runs":10}',
        0,clock_timestamp(),${tx.json(actor)})`;
    await tx`insert into routine_runs(id,workspace_id,routine_id,version_id,source_id,mode,
      trigger_kind,status,preview_id,finished_at)
      values(${runId},${workspace.id},${routineId},${versionId},${sourceId},'run','enrollment',
        'succeeded',null,clock_timestamp()),
        (${dryRunId},${workspace.id},null,null,${sourceId},'dry','preview','succeeded',
          ${previewId},clock_timestamp())`;
  });

  const reader = await app.mcpClient(keys.reader);
  const operator = await app.mcpClient(keys.operator);
  const outsider = await app.mcpClient(other.keys.reader);
  const noRead = await app.mcpClient(keys.noRead);
  try {
    const { tools } = await operator.listTools();
    const legacy = tools.filter(({ name }) => /routine|enrollment/.test(name));
    expect(legacy.map(({ name }) => name).sort()).toEqual(ROUTINE_HISTORY_TOOLS);
    expect(legacy.every(({ annotations }) => annotations?.readOnlyHint === true)).toBe(true);
    const readerTools = (await reader.listTools()).tools.map(({ name }) => name).sort();
    expect(readerTools).not.toContain('prepare_job');
    const guide = await reader.call<string>('get_guide', { name: 'routines' });
    expect(guide.body).toContain('where prepare_job is available');
    const briefing = await app.request<AgentBriefing>('/v1/agent-briefing', { key: keys.reader });
    expect(briefing.status).toBe(200);
    expect(briefing.body.tools.map(({ name }) => name).sort()).toEqual(readerTools);
    expect((await app.request('/v1/agent-briefing', { key: keys.noRead })).status).toBe(403);
    expect(await noRead.call('get_routine', { id: routineId })).toMatchObject({
      isError: true,
      body: { error: { code: 'forbidden' } },
    });

    const reads = [
      ['list_routines', {}, { routines: [{ id: routineId }] }],
      ['get_routine', { id: routineId }, { versions: [{ id: versionId }], runs: [{ id: runId }] }],
      ['get_routine_run', { routineId, runId }, { id: runId, status: 'succeeded' }],
      ['list_enrollments', { recordId }, { enrollments: [{ id: enrollmentId }] }],
      ['get_enrollment', { id: enrollmentId }, { id: enrollmentId, status: 'finished' }],
      ['get_routine_job', { jobId: runId, wait: 0 }, { id: runId, status: 'succeeded' }],
      [
        'get_routine_preview',
        { previewId, wait: 0 },
        { previewId, done: true, runs: [{ id: dryRunId }] },
      ],
    ] as const;
    for (const [tool, args, body] of reads) {
      expect(await reader.call(tool, args), tool).toMatchObject({ isError: false, body });
    }
    expect(await outsider.call('get_routine', { id: routineId })).toMatchObject({
      isError: true,
      body: { error: { code: 'not_found' } },
    });
    expect(await outsider.call('get_routine_preview', { previewId, wait: 0 })).toMatchObject({
      isError: true,
      body: { error: { code: 'not_found' } },
    });
  } finally {
    await Promise.all([reader.close(), operator.close(), outsider.close(), noRead.close()]);
  }
});
