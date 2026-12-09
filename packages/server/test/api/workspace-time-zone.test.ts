import { expect, it } from 'vitest';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();

it('reads and sets the workspace time zone without the routines API', async () => {
  const { request, setupWorkspace } = startTestApp(db);
  const { keys, workspace } = await setupWorkspace(
    { name: 'Schedules' },
    {
      admin: { actor: { type: 'user', id: 'owner' }, scopes: ['admin'] },
      member: { actor: { type: 'user', id: 'member' }, scopes: ['read', 'write'] },
    },
  );
  const other = await setupWorkspace(
    { name: 'Other schedules' },
    {
      admin: { actor: { type: 'user', id: 'other' }, scopes: ['admin'] },
    },
  );
  const path = '/v1/workspace/time-zone';
  expect((await request('/v1/routines/capabilities', { key: keys.admin })).status).toBe(404);
  expect((await request(path, { key: keys.member })).body).toEqual({ timeZone: 'UTC' });
  const change = (key: string, timeZone: string) =>
    request(path, { method: 'PUT', key, body: { timeZone } });
  expect((await change(keys.member, 'Europe/Paris')).status).toBe(403);
  expect((await change(keys.admin, 'Mars/Olympus')).status).toBe(422);
  expect((await change(keys.admin, 'Europe/Paris')).body).toEqual({ timeZone: 'Europe/Paris' });
  expect((await request(path, { key: keys.member })).body).toEqual({ timeZone: 'Europe/Paris' });
  expect((await request(path, { key: other.keys.admin })).body).toEqual({ timeZone: 'UTC' });
  expect(
    await db.owner`select settings->>'timeZone' as zone from workspaces where id=${workspace.id}`,
  ).toEqual([{ zone: 'Europe/Paris' }]);
});
