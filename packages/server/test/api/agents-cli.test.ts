import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { agentClients } from '../helpers/agent-clients.js';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();

describe('agents through the CLI login', () => {
  it('admits every route of a trusted login', async () => {
    const f = await agentClients(db);
    const cli = await f.cli(f.w.ada, true);
    const created = await cli.request('/v1/agents', {
      name: 'Follow-up',
      definition: f.w.definition(),
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const agent = (await created.json()) as { id: string; versionId: string };
    const steps: [path: string, body?: unknown][] = [
      ['/v1/agents'],
      [`/v1/agents/${agent.id}`],
      [`/v1/agents/${agent.id}/versions`, { definition: f.w.definition({ sendGapHours: 24 }) }],
      [`/v1/agents/${agent.id}/versions/${agent.versionId}/restore`, {}],
      [`/v1/agents/${agent.id}/state`, { state: 'on' }],
      [`/v1/agents/${agent.id}/messages`, { text: 'Write to Dana.', idempotencyKey: 'a' }],
      [`/v1/agents/${agent.id}/assignments`],
    ];
    for (const [path, body] of steps) {
      const response = await cli.request(path, body);
      expect(response.status, `${path}: ${await response.clone().text()}`).toBeLessThan(300);
    }
    const id = await f.w.start(agent.id);
    for (const [path, body] of [
      [`/v1/assignments/${id}`],
      [`/v1/assignments/${id}/runs`],
      [`/v1/assignments/${id}/actions`],
      [`/v1/assignments/${id}/messages`, { text: 'Hurry.', idempotencyKey: 'b' }],
      [`/v1/assignments/${id}/stop`, {}],
    ] as [string, unknown?][]) {
      const response = await cli.request(path, body);
      expect(response.status, `${path}: ${await response.clone().text()}`).toBeLessThan(300);
    }
    // Admitted too: these reach the service, which knows no such question or action.
    for (const path of [
      `/v1/assignments/${id}/questions/${randomUUID()}/answer`,
      `/v1/assignments/${id}/actions/${randomUUID()}/resolve`,
    ]) {
      const response = await cli.request(
        path,
        path.endsWith('answer') ? { text: 'Yes' } : { outcome: 'done' },
      );
      expect(response.status, await response.clone().text()).toBe(404);
      expect(await response.text()).not.toContain('no route');
    }
  });

  it('refuses the writes of a login its person does not trust, and keeps its reads', async () => {
    const f = await agentClients(db);
    const agent = await f.w.agent();
    const cli = await f.cli(f.w.ada, false);
    expect((await cli.request(`/v1/agents/${agent.id}`)).status).toBe(200);
    const refused = await cli.request(`/v1/agents/${agent.id}/state`, { state: 'paused' });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: 'trust_required' } });
    expect((await f.w.agents.get(f.w.caller, agent.id)).state).toBe('on');
  });

  it('lets an unattended window act, and notes each write in its history', async () => {
    const f = await agentClients(db);
    const agent = await f.w.agent();
    const id = await f.w.start(agent.id);
    const cli = await f.cli(f.w.ada, false);
    const window = await cli.unattended();
    const notices = () =>
      db.owner`select kind from cli_notices where window_id=${window} order by id`;
    const paused = await cli.request(`/v1/agents/${agent.id}/state`, { state: 'paused' });
    expect(paused.status, await paused.clone().text()).toBe(200);
    expect((await cli.request(`/v1/assignments/${id}/stop`, {})).status).toBe(200);
    expect(await notices()).toEqual([{ kind: 'Changed agents' }, { kind: 'Changed assignments' }]);

    // A closed window is no longer a yes.
    await db.owner`update cli_approvals set expires_at=now()-interval '1 second' where id=${window}`;
    const late = await cli.request(`/v1/agents/${agent.id}/state`, { state: 'on' });
    expect(late.status).toBe(403);
    expect((await f.w.agents.get(f.w.caller, agent.id)).state).toBe('paused');
    expect(await notices()).toHaveLength(2);
  });

  it('answers that there is no such route while RETAINER_AGENTS is off', async () => {
    const f = await agentClients(db, { off: true });
    const cli = await f.cli(f.w.ada, true);
    const response = await cli.request('/v1/agents');
    expect(response.status).toBe(404);
    expect(await response.text()).toContain('no route for GET /v1/agents');
  });
});
