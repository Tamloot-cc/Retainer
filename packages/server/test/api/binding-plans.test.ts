import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { Extensions } from '../../src/extensions/service.js';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { bindingStamp, extensionFixture, testCompanyBinding } from '../helpers/extensions.js';

const db = useTestDatabase();
const manifest = extensionFixture({
  name: 'dispatch',
  execution: 'standalone',
  scopes: ['read', 'write'],
  bindings: [
    {
      key: 'ticket',
      label: 'Tickets',
      description: 'Dispatch status for each ticket.',
      class: 'entity',
      access: 'write',
      required: true,
      owned: true,
      creates: true,
      create: {
        description: 'Fixture description.',
        universalId: randomUUID(),
        nameSingular: 'ticket',
        namePlural: 'tickets',
        labelSingular: 'Ticket',
        labelPlural: 'Tickets',
        labelField: 'status',
        fields: [],
      },
      fields: [
        {
          description: 'Fixture description.',
          key: 'status',
          label: 'Status',
          types: ['text'],
          required: true,
          owned: true,
          installationOwned: true,
          create: {
            description: 'Fixture description.',
            universalId: randomUUID(),
            name: 'status',
            label: 'Status',
            type: 'text',
          },
        },
        {
          description: 'Fixture description.',
          key: 'person',
          label: 'Person',
          types: ['relation'],
          required: false,
          lookup: true,
          target: 'person',
          create: {
            description: 'Fixture description.',
            universalId: randomUUID(),
            name: 'person',
            label: 'Person',
            type: 'relation',
          },
        },
      ],
    },
    {
      key: 'person',
      label: 'People',
      description: 'Optional contact target.',
      class: 'entity',
      access: 'read',
      required: false,
      fields: [],
    },
  ],
});
const contacts = extensionFixture({
  name: 'contacts',
  createPeople: 'everyone',
  settings: {
    createPeople: {
      type: 'string',
      label: 'Contact creation',
      secret: false,
      reconnect: false,
      required: false,
      default: 'everyone',
      options: ['never', 'everyone'],
    },
  },
  bindings: [
    {
      key: 'contacts',
      label: 'Contacts',
      description: 'Contacts created by the extension.',
      class: 'entity',
      access: 'write',
      required: true,
      creates: true,
      match: 'addresses',
      fields: [
        {
          description: 'Fixture description.',
          key: 'addresses',
          label: 'Addresses',
          types: ['emails'],
          required: true,
        },
        {
          description: 'Fixture description.',
          key: 'importState',
          label: 'Import state',
          types: ['text'],
          required: false,
          owned: true,
          installationOwned: true,
          create: {
            description: 'Fixture description.',
            universalId: randomUUID(),
            name: 'importState',
            label: 'Import state',
            type: 'text',
          },
        },
      ],
    },
  ],
});
const updateOnly = extensionFixture({
  name: 'company-editor',
  execution: 'standalone',
  scopes: ['read', 'write'],
  bindings: [
    {
      ...testCompanyBinding,
      creates: undefined,
      fields: testCompanyBinding.fields
        .filter((field) => field.key !== 'attachments')
        .map((field) => ({ ...field, lookup: undefined })),
    },
  ],
});
const noBindings = extensionFixture({
  ...manifest,
  version: '2.0.0',
  bindings: undefined,
  views: [],
});
const catalog = new ExtensionCatalog([
  { manifest, actorCeiling: 'integration' },
  { manifest: contacts, actorCeiling: 'integration' },
  { manifest: updateOnly, actorCeiling: 'integration' },
  { manifest: noBindings, actorCeiling: 'integration' },
]);
const installation = {
  registrationId: manifest.universalId,
  version: manifest.version,
  settings: {},
};

async function setup(extensionCatalog = catalog) {
  const app = startTestApp(db, { extensionCatalog });
  const { workspace, keys } = await app.setupWorkspace(
    { name: `Dispatch ${randomUUID()}` },
    {
      admin: {
        actor: { type: 'user', id: 'admin' },
        scopes: ['admin', 'read', 'write', 'schema:write'],
      },
      agent: { actor: { type: 'agent', id: 'setup' }, scopes: ['read', 'schema:write'] },
    },
  );
  const key = keys.admin;
  const change = (operations: unknown[], workspaceBindings?: unknown) =>
    app.request('/v1/schema/changes', { key, body: { operations, workspaceBindings } });
  const preview = (body = installation) => app.request('/v1/extensions/preview', { key, body });
  const commit = (planDigest: string, input = installation) =>
    app.request('/v1/extensions', {
      key,
      headers: { 'idempotency-key': randomUUID() },
      body: { ...input, planDigest },
    });
  return { app, key, keys, workspace, change, preview, commit };
}

it('directs a fresh workspace to setup before an extension adds business schema', async () => {
  const app = startTestApp(db, { extensionCatalog: catalog });
  const { keys } = await app.setupWorkspace(
    { name: 'Extension before onboarding', template: null },
    {
      admin: { actor: { type: 'user', id: 'admin' }, scopes: ['admin'] },
    },
  );
  const preview = await app.request('/v1/extensions/preview', {
    key: keys.admin,
    body: installation,
  });
  expect(preview.status, JSON.stringify(preview.body)).toBe(422);
  expect(preview.body.error).toMatchObject({
    code: 'workspace_setup_required',
    details: {
      issues: expect.arrayContaining([
        expect.objectContaining({ path: 'workspaceBindings.contact', requirement: 'required' }),
      ]),
    },
  });
  const schema = await app.request('/v1/schema', { key: keys.admin });
  expect(schema.body.workspace.initialized).toBe(false);
  expect(
    schema.body.objects.map((object: { nameSingular: string }) => object.nameSingular),
  ).toEqual(['calendarEntry']);
});

it('rejects an extension upgrade that would take ownership of the workspace contact label', async () => {
  const previous = {
    ...contacts,
    version: '0.9.0',
    bindings: contacts.bindings?.map((binding) => ({
      ...binding,
      fields: binding.fields.map(({ installationOwned: _installationOwned, ...field }) => field),
    })),
  };
  const h = await setup(
    new ExtensionCatalog([
      { manifest: previous, actorCeiling: 'integration' },
      { manifest: contacts, actorCeiling: 'integration' },
    ]),
  );
  const input = {
    registrationId: contacts.universalId,
    version: previous.version,
    settings: {},
    bindings: {
      contacts: {
        action: 'existing',
        objects: ['person'],
        fields: {
          addresses: { action: 'existing', field: 'emails' },
          importState: { action: 'create' },
        },
      },
    },
  };
  const reviewed = await h.preview(input);
  expect(reviewed.status, JSON.stringify(reviewed.body)).toBe(200);
  const installed = await h.commit(reviewed.body.planDigest, input);
  expect(installed.status, JSON.stringify(installed.body)).toBe(201);
  const changed = await h.change([
    { op: 'update_object', object: 'person', labelField: 'importState' },
  ]);
  expect(changed.body.status, JSON.stringify(changed.body)).toBe('applied');

  const upgradeInput = {
    registrationId: input.registrationId,
    version: contacts.version,
    settings: {},
    installationId: installed.body.id,
  };
  const upgrade = await h.preview(upgradeInput);
  expect(upgrade.status, JSON.stringify(upgrade.body)).toBe(422);
  expect(upgrade.body.error.details.issues).toContainEqual(
    expect.objectContaining({ path: 'workspaceBindings.contact.label', requirement: 'writable' }),
  );
});

it('creates a prefixed owned object, guards the plan, and fences standalone writes after rename', async () => {
  const h = await setup();
  const clash = await h.change([
    {
      op: 'create_object',
      object: {
        nameSingular: 'ticket',
        namePlural: 'tickets',
        labelSingular: 'Ticket',
        labelPlural: 'Tickets',
        labelField: 'name',
        fields: [{ name: 'name', type: 'text', label: 'Name' }],
      },
    },
  ]);
  expect(clash.status).toBe(200);
  const reviewed = await h.preview();
  expect(reviewed.status, JSON.stringify(reviewed.body)).toBe(200);
  expect(reviewed.body.bindings.ticket).toMatchObject({
    action: 'create',
    nameSingular: 'dispatchTicket',
  });
  const results = await Promise.all([
    h.commit(reviewed.body.planDigest),
    h.commit(reviewed.body.planDigest),
  ]);
  expect(results.map((row) => row.status).sort()).toEqual([201, 409]);
  const installed = results.find((row) => row.status === 201)?.body;
  const base = `/v1/extensions/${installed.id}`;
  expect((await h.app.request(`${base}/bindings`, { key: h.key })).status).toBe(404);
  const grant = await h.app.request(`${base}/keys`, {
    key: h.key,
    body: { expectedGeneration: installed.generation, scopes: ['read', 'write'] },
  });
  expect(grant.status, JSON.stringify(grant.body.error ?? null)).toBe(201);
  const key = grant.body.key as string;
  const bindings = await h.app.request(`${base}/bindings`, { key });
  expect(bindings.status).toBe(200);
  const ticket = bindings.body.bindings.ticket;
  const [object] = ticket.objects;
  const stamp = {
    bindings_revision: bindings.body.bindings_revision,
    objectId: object.id,
    fieldIds: Object.fromEntries(
      Object.values<{ name: string; id: string }>(ticket.fields).map((field) => [
        field.name,
        field.id,
      ]),
    ),
  };
  const created = await h.app.request(`/v1/objects/${object.name}/records`, {
    key,
    body: {
      values: { status: 'confirmed' },
      bindings: stamp,
    },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const record = `/v1/records/${created.body.id}`;
  expect(
    (
      await h.app.request(record, {
        key: h.key,
        method: 'PATCH',
        body: { values: { status: 'cancelled' } },
      })
    ).body.error.code,
  ).toBe('installation_owned');
  const person = await h.app.request('/v1/objects/person/records', {
    key: h.key,
    body: { values: { emails: 'ticket@example.test' } },
  });
  expect(person.status).toBe(201);
  expect(
    (
      await h.app.request(record, {
        key: h.key,
        method: 'PATCH',
        body: { values: { person: person.body.id } },
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await h.change([
        {
          op: 'create_field',
          object: object.name,
          field: { name: 'timezone', label: 'Time zone', type: 'text', isNullable: false },
        },
      ])
    ).status,
  ).toBe(409);
  const renamed = await h.change([
    { op: 'rename_field', object: object.name, field: 'status', name: 'state' },
  ]);
  expect(renamed.status).toBe(200);
  expect(
    (
      await h.change([
        {
          op: 'create_field',
          object: object.name,
          field: { name: 'status', label: 'Other status', type: 'text' },
        },
      ])
    ).status,
  ).toBe(200);
  const stale = await h.app.request(record, {
    key,
    method: 'PATCH',
    body: {
      bindings: stamp,
      values: { status: 'cancelled' },
    },
  });
  expect(stale.body.error.code).toBe('binding_unavailable');
});

it('serializes approval against deleting a prepared destination', async () => {
  const h = await setup();
  expect(
    (
      await h.change([
        {
          op: 'create_object',
          object: {
            nameSingular: 'patient',
            namePlural: 'patients',
            labelSingular: 'Patient',
            labelPlural: 'Patients',
            labelField: 'name',
            fields: [
              { name: 'name', label: 'Name', type: 'text' },
              { name: 'emails', label: 'Emails', type: 'emails', isUnique: true },
              { name: 'phones', label: 'Phones', type: 'phones' },
            ],
          },
        },
      ])
    ).status,
  ).toBe(200);
  const reviewed = await h.preview();
  expect(reviewed.status, JSON.stringify(reviewed.body)).toBe(200);
  const [approved, removed] = await Promise.all([
    h.commit(reviewed.body.planDigest),
    h.change([{ op: 'delete_object', object: 'person' }], {
      contact: { object: 'patient', emails: 'emails', phones: 'phones' },
      conversation: { object: 'conversation', notes: 'notes' },
    }),
  ]);
  if (approved.status === 201) {
    expect(removed.status).toBe(422);
    expect(removed.body.error.details.issues[0].message).toContain('Dispatch');
  } else {
    expect(approved.status).toBe(409);
    expect(removed.status).toBe(200);
  }
});

it('shows an agent proposal separately and installs the displayed defaults', async () => {
  const h = await setup();
  const input = { ...installation, bindings: { person: { action: 'skip' } } };
  const agent = await h.app.mcpClient(h.keys.agent);
  try {
    const proposal = await agent.call('preview_extension', input);
    expect(proposal.isError, JSON.stringify(proposal.body)).toBe(false);
    expect(proposal.body.bindings.person).toEqual({ action: 'skip' });
  } finally {
    await agent.close();
  }
  const { body: catalog } = await h.app.request('/v1/extensions/catalog', { key: h.key });
  expect(catalog.releases[0]?.bindingProposal).toMatchObject({
    choices: input.bindings,
    proposedBy: { type: 'agent', id: 'setup' },
  });
  const publicCatalog = await h.app.request('/v1/extensions/catalog', { key: h.keys.agent });
  expect(publicCatalog.body.releases[0]?.bindingProposal).toBeUndefined();
  expect((await h.app.request('/v1/extensions', { key: h.key })).body.installations).toEqual([]);
  expect((await h.app.request('/v1/schema', { key: h.key })).body.objects).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ nameSingular: 'ticket' })]),
  );
  const review = await h.preview();
  expect(review.body.bindings.person).toMatchObject({ action: 'existing', objects: ['person'] });
  expect((await h.commit(review.body.planDigest)).status).toBe(201);
});

it('releases an uninstalled object and replaces its deleted contribution with fresh IDs', async () => {
  const h = await setup();
  const first = await h.preview();
  const installed = await h.commit(first.body.planDigest);
  expect(installed.status).toBe(201);
  const id = installed.body.id;
  const details = async () => (await h.app.request(`/v1/extensions/${id}`, { key: h.key })).body;
  const original = (await details()).contributions.find(
    (entry: { kind: string }) => entry.kind === 'object',
  );
  const uninstall = await h.app.request(`/v1/extensions/${id}/uninstall`, {
    key: h.key,
    method: 'POST',
  });
  expect(uninstall.body.state).toBe('uninstalled');
  expect((await h.change([{ op: 'delete_object', object: 'ticket' }])).status).toBe(200);
  const next = await h.preview();
  expect(next.status, JSON.stringify(next.body)).toBe(200);
  expect((await h.commit(next.body.planDigest)).status).toBe(201);
  const objects = (await details()).contributions.filter(
    (entry: { kind: string }) => entry.kind === 'object',
  );
  expect(objects).toHaveLength(1);
  expect(objects[0].elementId).not.toBe(original.elementId);
  expect(objects[0].universalId).not.toBe(original.universalId);
});

it('names duplicate records before asking the admin to approve a unique match field', async () => {
  const h = await setup();
  expect(
    (
      await h.change([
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
              { name: 'addresses', label: 'Addresses', type: 'emails' },
            ],
          },
        },
      ])
    ).status,
  ).toBe(200);
  for (const name of ['First customer', 'Second customer']) {
    expect(
      (
        await h.app.request('/v1/objects/customer/records', {
          key: h.key,
          body: { values: { name, addresses: 'shared@example.test' } },
        })
      ).status,
    ).toBe(201);
  }
  const review = await h.app.request('/v1/extensions/preview', {
    key: h.key,
    body: {
      registrationId: contacts.universalId,
      version: contacts.version,
      settings: {},
      bindings: {
        contacts: {
          action: 'existing',
          objects: ['customer'],
          fields: { addresses: { action: 'existing', field: 'addresses' } },
        },
      },
    },
  });
  expect(review.status, JSON.stringify(review.body)).toBe(422);
  expect(review.body.error.code).toBe('bindings_invalid');
  expect(review.body.error.message).toContain('First customer, Second customer');
});

it('refuses to make an existing workspace field installation-owned', async () => {
  const h = await setup();
  expect(
    (
      await h.change([
        {
          op: 'create_object',
          object: {
            nameSingular: 'subscriber',
            namePlural: 'subscribers',
            labelSingular: 'Subscriber',
            labelPlural: 'Subscribers',
            labelField: 'name',
            fields: [
              { name: 'name', label: 'Name', type: 'text' },
              { name: 'addresses', label: 'Addresses', type: 'emails' },
              { name: 'status', label: 'Status', type: 'text' },
            ],
          },
        },
      ])
    ).status,
  ).toBe(200);
  const review = await h.app.request('/v1/extensions/preview', {
    key: h.key,
    body: {
      registrationId: contacts.universalId,
      version: contacts.version,
      settings: {},
      bindings: {
        contacts: {
          action: 'existing',
          objects: ['subscriber'],
          fields: { importState: { action: 'existing', field: 'status' } },
        },
      },
    },
  });
  expect(review.status, JSON.stringify(review.body)).toBe(422);
  expect(review.body.error.code).toBe('bindings_invalid');
  expect(review.body.error.details.bindings).toContainEqual({
    binding: 'contacts',
    field: 'importState',
    message: 'Create Import state. This field must belong to the installation.',
  });
});

it('checks both standalone merge objects and leaves ordinary merge errors to the merge engine', async () => {
  const h = await setup();
  const reviewed = await h.preview();
  const installed = await h.commit(reviewed.body.planDigest);
  const base = `/v1/extensions/${installed.body.id}`;
  const credentials = await h.app.request(`${base}/keys`, {
    key: h.key,
    body: { expectedGeneration: installed.body.generation, scopes: ['read', 'write'] },
  });
  const key = credentials.body.key;
  const plan = await h.app.request(`${base}/bindings`, { key });
  const bindings = bindingStamp(plan.body, 'ticket');
  const ticket = await h.app.request('/v1/objects/ticket/records', {
    key,
    body: { values: { status: 'Open' }, bindings },
  });
  expect(ticket.status).toBe(201);
  const person = await h.app.request('/v1/objects/person/records', {
    key: h.key,
    body: { values: { name: 'Other object' } },
  });
  const merge = (target: string, source: string, credential: string) =>
    h.app.request(`/v1/records/${target}/merge`, {
      key: credential,
      body: { recordId: source, ...(credential === key ? { bindings } : {}) },
    });
  const foreign = await merge(ticket.body.id, person.body.id, key);
  expect(foreign.body.error.code).toBe('binding_unavailable');
  const missing = randomUUID();
  expect((await merge(missing, missing, h.key)).body.error.code).toBe('invalid_merge');
});

it('replays a committed standalone create after its binding revision changes', async () => {
  const h = await setup();
  const reviewed = await h.preview();
  const installed = await h.commit(reviewed.body.planDigest);
  const base = `/v1/extensions/${installed.body.id}`;
  const credentials = await h.app.request(`${base}/keys`, {
    key: h.key,
    body: { expectedGeneration: installed.body.generation, scopes: ['read', 'write'] },
  });
  const key = credentials.body.key;
  const plan = await h.app.request(`${base}/bindings`, { key });
  const bindings = bindingStamp(plan.body, 'ticket');
  const create = (idempotencyKey: string) =>
    h.app.request('/v1/objects/ticket/records', {
      key,
      headers: { 'Idempotency-Key': idempotencyKey },
      body: { values: { status: 'Open' }, bindings },
    });
  const original = await create('first-create');
  expect(original.status).toBe(201);
  const rebinding = await h.app.request(`${base}/bindings`, {
    key: h.key,
    method: 'POST',
    body: {
      releaseDigest: installed.body.releaseDigest,
      revision: installed.body.bindingsRevision,
      changes: [{ binding: 'person', action: 'skip' }],
    },
  });
  expect(rebinding.status, JSON.stringify(rebinding.body)).toBe(200);
  const next = await h.app.request(`${base}/bindings`, { key });
  expect(next.body.bindings_revision).toBeGreaterThan(bindings.bindings_revision);
  expect((await create('first-create')).body).toEqual(original.body);
  expect((await create('new-create')).body.error.code).toBe('binding_unavailable');
});

it('accepts sending the reviewed creation default when the stored setting was omitted', async () => {
  const h = await setup(
    new ExtensionCatalog([
      {
        manifest: extensionFixture({ ...contacts, execution: 'standalone' }),
        actorCeiling: 'integration',
      },
    ]),
  );
  const input = {
    registrationId: contacts.universalId,
    version: contacts.version,
    settings: {},
    bindings: {
      contacts: {
        action: 'existing',
        objects: ['person'],
        fields: { addresses: { action: 'existing', field: 'emails' } },
      },
    },
  };
  const preview = await h.app.request('/v1/extensions/preview', { key: h.key, body: input });
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  const installed = await h.app.request('/v1/extensions', {
    key: h.key,
    headers: { 'Idempotency-Key': randomUUID() },
    body: { ...input, planDigest: preview.body.planDigest },
  });
  expect(installed.status, JSON.stringify(installed.body)).toBe(201);
  expect(installed.body.settings).toEqual({});
  const save = (createPeople: string, expectedRevision: number) =>
    h.app.request(`/v1/extensions/${installed.body.id}/settings`, {
      key: h.key,
      method: 'PATCH',
      body: { settings: { createPeople }, expectedRevision },
    });
  const saved = await save('everyone', installed.body.settingsRevision);
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  const detail = await h.app.request(`/v1/extensions/${installed.body.id}`, { key: h.key });
  const changed = await save('never', saved.body.settingsRevision);
  expect(changed.status, JSON.stringify(changed.body)).toBe(200);
  expect(changed.body.settings.createPeople).toBe('never');
  expect(changed.body.bindingsRevision).toBeGreaterThan(detail.body.bindingsRevision);
  expect((await save('everyone', saved.body.settingsRevision)).status).toBe(409);
});

it('changes nothing when duplicates block adding people, and everything once they are gone', async () => {
  const h = await setup(
    new ExtensionCatalog([
      {
        manifest: extensionFixture({ ...contacts, execution: 'standalone' }),
        actorCeiling: 'integration',
      },
    ]),
  );
  const made = await h.change([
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
          { name: 'addresses', label: 'Addresses', type: 'emails' },
        ],
      },
    },
  ]);
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  const records: string[] = [];
  for (const name of ['First customer', 'Second customer']) {
    const record = await h.app.request('/v1/objects/customer/records', {
      key: h.key,
      body: { values: { name, addresses: 'shared@example.test' } },
    });
    expect(record.status).toBe(201);
    records.push(record.body.id);
  }
  const input = {
    registrationId: contacts.universalId,
    version: contacts.version,
    settings: { createPeople: 'never' },
    bindings: {
      contacts: {
        action: 'existing',
        objects: ['customer'],
        fields: { addresses: { action: 'existing', field: 'addresses' } },
      },
    },
  };
  const reviewed = await h.preview(input);
  expect(reviewed.status, JSON.stringify(reviewed.body)).toBe(200);
  const installed = await h.commit(reviewed.body.planDigest, input);
  expect(installed.status, JSON.stringify(installed.body)).toBe(201);
  const id = installed.body.id;
  await db.owner`insert into source_sync_state
    (workspace_id,installation_id,generation,scan_id,mode,lower_bound,upper_bound)
    values (${h.workspace.id},${id},1,${randomUUID()},'updated',now(),now())`;
  const stored = async () => {
    const [row] = await db.owner`select settings,settings_revision,bindings,bindings_revision,
      (select count(*)::int from source_sync_state where installation_id=${id}) cursors,
      (select f.is_unique from fields f join object_types o on o.id=f.object_type_id
        where o.workspace_id=${h.workspace.id} and o.name_singular='customer' and f.name='addresses') is_unique
      from extension_installations where id=${id}`;
    return row!;
  };
  const save = () =>
    h.app.request(`/v1/extensions/${id}/settings`, {
      key: h.key,
      method: 'PATCH',
      body: {
        settings: { createPeople: 'everyone' },
        expectedRevision: installed.body.settingsRevision,
      },
    });

  const before = await stored();
  expect(before).toMatchObject({ cursors: 1, is_unique: false });
  const blocked = await save();
  expect(blocked.status, JSON.stringify(blocked.body)).toBe(422);
  expect(blocked.body.error.message).toContain('First customer, Second customer');
  expect(await stored()).toEqual(before);

  const fixed = await h.app.request(`/v1/records/${records[1]}`, {
    method: 'PATCH',
    key: h.key,
    body: { values: { addresses: 'second@example.test' } },
  });
  expect(fixed.status, JSON.stringify(fixed.body)).toBe(200);
  const saved = await save();
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  const after = await stored();
  expect(after).toMatchObject({
    settings: { createPeople: 'everyone' },
    bindings: { createPeople: 'everyone' },
    cursors: 0,
    is_unique: true,
  });
  expect(after.bindings_revision).toBeGreaterThan(before.bindings_revision);
});

it('allows standalone updates and matched upserts through an update-only binding', async () => {
  const h = await setup();
  const input = {
    registrationId: updateOnly.universalId,
    version: updateOnly.version,
    settings: {},
  };
  const reviewed = await h.preview(input);
  expect(reviewed.status, JSON.stringify(reviewed.body)).toBe(200);
  const installed = await h.commit(reviewed.body.planDigest, input);
  expect(installed.status, JSON.stringify(installed.body)).toBe(201);
  const base = `/v1/extensions/${installed.body.id}`;
  const issued = await h.app.request(`${base}/keys`, {
    key: h.key,
    body: { expectedGeneration: installed.body.generation, scopes: ['read', 'write'] },
  });
  expect(issued.status).toBe(201);
  const key = issued.body.key;
  const plan = await h.app.request(`${base}/bindings`, { key });
  const bindings = bindingStamp(plan.body, 'company');

  const denied = await h.app.request('/v1/objects/company/records', {
    key,
    body: { bindings, values: { name: 'New company', externalKey: 'new' } },
  });
  expect(denied.status, JSON.stringify(denied.body)).toBe(201);

  const original = await h.app.request('/v1/objects/company/records', {
    key: h.key,
    body: { values: { externalKey: 'existing' } },
  });
  expect(original.status).toBe(201);
  const updated = await h.app.request(`/v1/records/${original.body.id}`, {
    method: 'PATCH',
    key,
    body: { bindings, values: { name: 'Edited' } },
  });
  expect(updated.status).toBe(200);
  expect(updated.body.record.fields.name).toBe('Edited');

  const upsert = (externalKey: string) =>
    h.app.request('/v1/objects/company/upsert', {
      key,
      body: { bindings, match: { externalKey }, values: { name: 'Upserted' }, ifMissing: 'create' },
    });
  const missing = await upsert('missing');
  expect(missing.body.created).toBe(true);
  const matched = await upsert('existing');
  expect(matched.status).toBe(200);
  expect(matched.body).toMatchObject({
    id: original.body.id,
    created: false,
    record: { fields: { name: 'Upserted' } },
  });
});

it('releases owned objects and fields when the reviewed upgrade drops the bindings', async () => {
  const h = await setup();
  const reviewed = await h.preview();
  const installed = await h.commit(reviewed.body.planDigest);
  expect(installed.status).toBe(201);
  const base = `/v1/extensions/${installed.body.id}`;
  const [before] =
    await db.owner`select bindings_revision from extension_installations where id=${installed.body.id}`;
  const details = await h.app.request(base, { key: h.key });
  expect(details.body.contributions.map((entry: { kind: string }) => entry.kind)).toEqual(
    expect.arrayContaining(['object', 'field']),
  );
  const removeStatus = () => h.change([{ op: 'delete_field', object: 'ticket', field: 'status' }]);
  expect((await removeStatus()).status).toBe(422);

  const extensions = new Extensions(h.app.sql, catalog);
  expect(await extensions.autoUpgrade(h.workspace.id, installed.body.id)).toBe('upgraded');
  expect((await h.app.request(base, { key: h.key })).body.contributions).toEqual([]);
  const [after] =
    await db.owner`select bindings,bindings_revision from extension_installations where id=${installed.body.id}`;
  expect(after).toEqual({ bindings: null, bindings_revision: before?.bindings_revision + 1 });

  const schema = await h.app.request('/v1/schema', { key: h.key });
  const ticket = schema.body.objects.find(
    (entry: { nameSingular: string }) => entry.nameSingular === 'ticket',
  );
  expect(ticket.fields).toEqual(
    expect.arrayContaining([expect.objectContaining({ name: 'status', readOnly: false })]),
  );
  expect((await h.change([{ op: 'delete_object', object: 'ticket' }])).status).toBe(200);
});

it('keeps a dismissed field dismissed across an upgrade on its own created object', async () => {
  const next = extensionFixture({ ...manifest, version: '2.0.0' });
  const releases = new ExtensionCatalog(
    [manifest, next].map((item) => ({ manifest: item, actorCeiling: 'integration' })),
  );
  const h = await setup(releases);
  const plan = await h.preview();
  const installed = await h.commit(plan.body.planDigest);
  const path = `/v1/extensions/${installed.body.id}`;
  const detail = (await h.app.request(path, { key: h.key })).body;
  const dismissed = await h.app.request(`${path}/bindings`, {
    key: h.key,
    body: {
      releaseDigest: detail.releaseDigest,
      revision: detail.bindingsRevision,
      changes: [{ binding: 'ticket', field: 'status', action: 'skip' }],
    },
  });
  expect(dismissed.status, JSON.stringify(dismissed.body)).toBe(200);
  expect(
    await new Extensions(h.app.sql, releases).autoUpgrade(h.workspace.id, installed.body.id),
  ).toBe('upgraded');
  const updated = (await h.app.request(path, { key: h.key })).body;
  expect(updated.bindingChoices.ticket.fields.status).toEqual({ action: 'skip' });
  expect(updated.waiting).not.toContainEqual(
    expect.objectContaining({ binding: 'ticket', key: 'status' }),
  );
});

it('serializes destination approval against an upgrade and preserves dismissed keys across releases', async () => {
  const next = extensionFixture({ ...updateOnly, version: '2.0.0' });
  const releases = new ExtensionCatalog(
    [updateOnly, next].map((manifest) => ({ manifest, actorCeiling: 'integration' })),
  );
  const h = await setup(releases);
  const input = {
    registrationId: updateOnly.universalId,
    version: updateOnly.version,
    settings: {},
    bindings: { company: { action: 'existing', objects: ['company'] } },
  };
  const preview = await h.preview(input);
  const installed = await h.commit(preview.body.planDigest, input);
  expect(installed.status, JSON.stringify(installed.body)).toBe(201);
  const base = `/v1/extensions/${installed.body.id}`;
  const read = async () => (await h.app.request(base, { key: h.key })).body;
  const initial = await read();
  expect(initial.waiting).toContainEqual(
    expect.objectContaining({ kind: 'field', binding: 'company', key: 'name' }),
  );
  const approve = (detail: typeof initial, changes: unknown[]) =>
    h.app.request(`${base}/bindings`, {
      key: h.key,
      body: { releaseDigest: detail.releaseDigest, revision: detail.bindingsRevision, changes },
    });
  const external = { binding: 'company', field: 'externalKey', action: 'create' };
  const [one, two] = await Promise.all([
    approve(initial, [external]),
    approve(initial, [external]),
  ]);
  expect([one.status, two.status].sort()).toEqual([200, 409]);
  const mapped = await read();
  expect(mapped.bindingChoices.company.fields.externalKey.field).toBe('externalKey');
  const dismiss = { binding: 'company', field: 'externalKey', action: 'skip' };
  const service = new Extensions(h.app.sql, releases);
  const [decision, upgrade] = await Promise.all([
    approve(mapped, [dismiss]),
    service.autoUpgrade(h.workspace.id, installed.body.id),
  ]);
  expect(upgrade).toBe('upgraded');
  if (decision.status === 409) expect((await approve(await read(), [dismiss])).status).toBe(200);
  else expect(decision.status).toBe(200);
  const later = extensionFixture({ ...next, version: '3.0.0' });
  const newest = new ExtensionCatalog(
    [next, later].map((manifest) => ({ manifest, actorCeiling: 'integration' })),
  );
  expect(
    await new Extensions(h.app.sql, newest).autoUpgrade(h.workspace.id, installed.body.id),
  ).toBe('upgraded');
  const final = await read();
  expect(final.version).toBe('3.0.0');
  expect(final.bindingChoices.company.fields.externalKey).toEqual({ action: 'skip' });
  expect(final.waiting.map((item: { key: string }) => item.key)).toContain('name');
  expect(final.waiting.map((item: { key: string }) => item.key)).not.toContain('externalKey');
  expect((await approve(initial, [external])).status).toBe(409);
});

it('uses the displayed field ID when a waiting target is renamed and its name reused', async () => {
  const h = await setup();
  const input = {
    registrationId: updateOnly.universalId,
    version: updateOnly.version,
    settings: {},
    bindings: { company: { action: 'existing', objects: ['company'] } },
  };
  const preview = await h.preview(input);
  const installed = await h.commit(preview.body.planDigest, input);
  const base = `/v1/extensions/${installed.body.id}`;
  const detail = (await h.app.request(base, { key: h.key })).body;
  const company = detail.bindingTargets.find((obj: { name: string }) => obj.name === 'company');
  const chosen = company.fields.find((f: { name: string }) => f.name === 'name');
  expect(
    (await h.change([{ op: 'rename_field', object: 'company', field: 'name', name: 'legalName' }]))
      .status,
  ).toBe(200);
  expect(
    (
      await h.change([
        {
          op: 'create_field',
          object: 'company',
          field: { name: 'name', label: 'Other name', type: 'text' },
        },
      ])
    ).status,
  ).toBe(200);
  const applied = await h.app.request(`${base}/bindings`, {
    key: h.key,
    body: {
      releaseDigest: detail.releaseDigest,
      revision: detail.bindingsRevision,
      changes: [{ binding: 'company', field: 'name', action: 'existing', id: chosen.id }],
    },
  });
  expect(applied.status, JSON.stringify(applied.body)).toBe(200);
  expect(
    (await h.app.request(base, { key: h.key })).body.bindingChoices.company.fields.name.field,
  ).toBe('legalName');
});

it('resolves select values against the newly selected field', async () => {
  const target = extensionFixture({
    ...updateOnly,
    bindings: [
      {
        key: 'company',
        label: 'Companies',
        description: 'Company status',
        class: 'entity',
        access: 'write',
        required: true,
        fields: [
          {
            key: 'status',
            label: 'Status',
            description: 'Status',
            types: ['select'],
            required: true,
            values: ['open', 'done'],
          },
        ],
      },
    ],
  });
  const h = await setup(new ExtensionCatalog([{ manifest: target, actorCeiling: 'integration' }]));
  for (const [name, options] of [
    ['priorStatus', ['todo', 'completed']],
    ['newStatus', ['open', 'done']],
  ] as const) {
    const schema = await h.change([
      {
        op: 'create_field',
        object: 'company',
        field: {
          name,
          label: name,
          type: 'select',
          settings: { options: options.map((value) => ({ value, label: value })) },
        },
      },
    ]);
    expect(schema.status, JSON.stringify(schema.body)).toBe(200);
  }
  const input = {
    registrationId: target.universalId,
    version: target.version,
    settings: {},
    bindings: {
      company: {
        action: 'existing',
        objects: ['company'],
        fields: {
          status: {
            action: 'existing',
            field: 'priorStatus',
            values: { open: 'todo', done: 'completed' },
          },
        },
      },
    },
  };
  const preview = await h.preview(input);
  const installed = await h.commit(preview.body.planDigest, input);
  expect(installed.status, JSON.stringify(installed.body)).toBe(201);
  const path = `/v1/extensions/${installed.body.id}`;
  const detail = (await h.app.request(path, { key: h.key })).body;
  const company = detail.bindingTargets.find((obj: { name: string }) => obj.name === 'company');
  const prior = company.fields.find((f: { name: string }) => f.name === 'priorStatus');
  const unchanged = await h.app.request(`${path}/bindings`, {
    key: h.key,
    body: {
      releaseDigest: detail.releaseDigest,
      revision: detail.bindingsRevision,
      changes: [{ binding: 'company', field: 'status', action: 'existing', id: prior.id }],
    },
  });
  expect(unchanged.status, JSON.stringify(unchanged.body)).toBe(200);
  expect(unchanged.body.bindingsRevision).toBe(detail.bindingsRevision);
  expect(
    (await h.app.request(path, { key: h.key })).body.bindingChoices.company.fields.status.values,
  ).toEqual({ open: 'todo', done: 'completed' });
  const field = company.fields.find((f: { name: string }) => f.name === 'newStatus');
  const updated = await h.app.request(`${path}/bindings`, {
    key: h.key,
    body: {
      releaseDigest: detail.releaseDigest,
      revision: detail.bindingsRevision,
      changes: [{ binding: 'company', field: 'status', action: 'existing', id: field.id }],
    },
  });
  expect(updated.status, JSON.stringify(updated.body)).toBe(200);
  expect(
    (await h.app.request(path, { key: h.key })).body.bindingChoices.company.fields.status,
  ).toMatchObject({ field: 'newStatus', values: { open: 'open', done: 'done' } });
});

it('keeps a mapped select destination when a release adds a value', async () => {
  const statusBinding = (values: string[]) => ({
    key: 'company',
    label: 'Companies',
    description: 'Company status',
    class: 'entity' as const,
    access: 'write' as const,
    required: true,
    fields: [
      {
        key: 'status',
        label: 'Status',
        description: 'Status',
        types: ['select' as const],
        required: true,
        values,
      },
    ],
  });
  const first = extensionFixture({ ...updateOnly, bindings: [statusBinding(['open', 'done'])] });
  const next = extensionFixture({
    ...first,
    version: '1.1.0',
    bindings: [statusBinding(['open', 'done', 'archived'])],
  });
  const releases = new ExtensionCatalog(
    [first, next].map((manifest) => ({ manifest, actorCeiling: 'integration' as const })),
  );
  const h = await setup(releases);
  const schema = await h.change([
    {
      op: 'create_field',
      object: 'company',
      field: {
        name: 'stage',
        label: 'Stage',
        type: 'select',
        settings: {
          options: ['todo', 'completed', 'archived'].map((value) => ({ value, label: value })),
        },
      },
    },
  ]);
  expect(schema.status, JSON.stringify(schema.body)).toBe(200);
  const input = {
    registrationId: first.universalId,
    version: first.version,
    settings: {},
    bindings: {
      company: {
        action: 'existing',
        objects: ['company'],
        fields: {
          status: {
            action: 'existing',
            field: 'stage',
            values: { open: 'todo', done: 'completed' },
          },
        },
      },
    },
  };
  const preview = await h.preview(input);
  const installed = await h.commit(preview.body.planDigest, input);
  expect(installed.status, JSON.stringify(installed.body)).toBe(201);
  expect(
    await new Extensions(h.app.sql, releases).autoUpgrade(h.workspace.id, installed.body.id),
  ).toBe('upgraded');
  const after = (await h.app.request(`/v1/extensions/${installed.body.id}`, { key: h.key })).body;
  expect(after.version).toBe('1.1.0');
  expect(after.bindingChoices.company.fields.status).toMatchObject({
    field: 'stage',
    values: { open: 'todo', done: 'completed', archived: 'archived' },
  });
});

it('requires the target binding before approving a waiting relation', async () => {
  const h = await setup();
  const input = { ...installation, bindings: {} };
  const preview = await h.preview(input);
  const installed = await h.commit(preview.body.planDigest, input);
  const path = `/v1/extensions/${installed.body.id}`;
  const detail = (await h.app.request(path, { key: h.key })).body;
  const refused = await h.app.request(`${path}/bindings`, {
    key: h.key,
    body: {
      releaseDigest: detail.releaseDigest,
      revision: detail.bindingsRevision,
      changes: [{ binding: 'ticket', field: 'person', action: 'create' }],
    },
  });
  expect(refused.status).toBe(409);
  expect(refused.body.error.message).toMatch(/target binding/i);
  expect((await h.app.request(path, { key: h.key })).body.bindingsRevision).toBe(
    detail.bindingsRevision,
  );
});
