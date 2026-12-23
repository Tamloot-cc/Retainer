import type { SchemaDescription, SimpleSidebarSettings } from '@retainer/shared';
import { expect, it } from 'vitest';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();

it('shares the admin selection, keeps the bound contact, and follows object identity', async () => {
  const { request, setupWorkspace } = startTestApp(db);
  const { keys } = await setupWorkspace(
    { name: 'Clinic', template: 'clinic' },
    {
      admin: { actor: { type: 'user', id: 'owner' }, scopes: ['admin'] },
      member: { actor: { type: 'user', id: 'member' }, scopes: ['read', 'write'] },
      agent: { actor: { type: 'agent', id: 'agent' }, scopes: ['admin'] },
    },
  );
  const other = await setupWorkspace(
    { name: 'Other workspace' },
    {
      admin: { actor: { type: 'user', id: 'other' }, scopes: ['admin'] },
    },
  );
  const path = '/v1/workspace/simple-sidebar';
  const get = (key: string) => request<SimpleSidebarSettings>(path, { key });
  const put = (key: string, objectIds: string[], tools: string[] = []) =>
    request<SimpleSidebarSettings>(path, {
      key,
      method: 'PUT',
      body: { tools, objectIds },
    });
  const initial = (await get(keys.admin)).body;
  const contact = initial.objects.find((object) => object.required);
  const optional = initial.objects.find((object) => !object.required);
  if (!contact || !optional) throw new Error('missing workspace types');
  expect(contact.name).toBe('patient');
  expect(initial.objects.every((object) => object.visible)).toBe(true);
  expect((await put(keys.member, [])).status).toBe(403);
  expect((await put(keys.agent, [])).status).toBe(403);
  const foreignObject = (await get(other.keys.admin)).body.objects[0];
  if (!foreignObject) throw new Error('missing other workspace type');
  expect((await put(keys.admin, [foreignObject.id])).status).toBe(422);
  expect((await put(keys.admin, [])).status).toBe(200);
  expect((await get(keys.member)).body).toMatchObject({
    tools: [],
    objects: initial.objects.map((object) => ({ id: object.id, visible: object.required })),
  });
  expect((await get(other.keys.admin)).body.tools).not.toEqual([]);
  expect((await put(keys.admin, [optional.id], ['pages'])).status).toBe(200);
  expect((await get(keys.member)).body.tools).toEqual(['pages']);
  const renamed = await request('/v1/schema/changes', {
    key: keys.admin,
    body: {
      operations: [
        {
          op: 'rename_object',
          object: optional.name,
          nameSingular: 'renamedSidebarObject',
          namePlural: 'renamedSidebarObjects',
        },
      ],
    },
  });
  expect(renamed.body.status).toBe('applied');
  expect((await get(keys.member)).body.objects).toContainEqual(
    expect.objectContaining({ id: optional.id, name: 'renamedSidebarObject', visible: true }),
  );
  const bindings = (await request<SchemaDescription>('/v1/schema', { key: keys.admin })).body
    .workspaceBindings.current;
  if (!bindings) throw new Error('missing workspace bindings');
  const rebind = await request('/v1/schema/changes', {
    key: keys.admin,
    body: {
      operations: [
        {
          op: 'create_object',
          object: {
            nameSingular: 'customer',
            namePlural: 'customers',
            labelSingular: 'Customer',
            labelPlural: 'Customers',
            labelField: 'name',
            fields: [
              { name: 'name', label: 'Name', type: 'text' },
              { name: 'emails', label: 'Emails', type: 'emails', isUnique: true },
              { name: 'phones', label: 'Phones', type: 'phones' },
            ],
          },
        },
      ],
      workspaceBindings: {
        contact: { object: 'customer', emails: 'emails', phones: 'phones' },
        conversation: {
          object: bindings.conversation.object.name,
          notes: bindings.conversation.notes.name,
        },
      },
    },
  });
  expect(rebind.body.status).toBe('applied');
  expect((await get(keys.member)).body.objects).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: 'patient', required: false, visible: true }),
      expect.objectContaining({ name: 'customer', required: true, visible: true }),
    ]),
  );
});
