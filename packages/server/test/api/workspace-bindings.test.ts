import { RetainerClient } from '@retainer/sdk';
import type { SchemaDescription, SchemaOperation, WorkspaceBindingsInput } from '@retainer/shared';
import { describe, expect, it } from 'vitest';
import { TEMPLATE_NAMES } from '../../src/templates/index.js';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase({ perTestPools: true });
const starterBindings: WorkspaceBindingsInput = {
  contact: { object: 'person', emails: 'emails', phones: 'phones' },
  conversation: { object: 'conversation', notes: 'notes' },
};
const bindings: WorkspaceBindingsInput = {
  contact: { object: 'patient', emails: 'personalEmail', phones: 'phoneNumbers' },
  conversation: { object: 'consultation', notes: 'visitNotes' },
};
const design: SchemaOperation[] = [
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
        { name: 'personalEmail', label: 'Email', type: 'emails', isUnique: true },
        { name: 'phoneNumbers', label: 'Phone', type: 'phones' },
      ],
    },
  },
  {
    op: 'create_object',
    object: {
      nameSingular: 'consultation',
      namePlural: 'consultations',
      labelSingular: 'Consultation',
      labelPlural: 'Consultations',
      class: 'event',
      fields: [{ name: 'visitNotes', label: 'Visit notes', type: 'text' }],
    },
  },
];

async function fixture(name: string, template: string | null = null) {
  const app = startTestApp(db);
  const { workspace, keys } = await app.setupWorkspace(
    { name, template },
    {
      agent: { actor: { type: 'agent', id: 'setup' }, scopes: ['read', 'write', 'schema:write'] },
      admin: { actor: { type: 'user', id: 'reviewer' }, scopes: ['admin'] },
    },
  );
  const sdk = (key: string) =>
    new RetainerClient({
      baseUrl: 'http://retainer.test',
      apiKey: key,
      fetch: app.inProcessFetch,
    });
  return { app, workspace, keys, sdk: sdk(keys.agent), admin: sdk(keys.admin) };
}

describe('workspace schema contract', () => {
  it('requires admin approval to bind an already initialized workspace', async () => {
    const { sdk, admin, workspace } = await fixture('Existing workspace', 'starter');
    await db.owner`update workspaces set workspace_bindings=null where id=${workspace.id}`;

    const result = await sdk.proposeSchemaChange([], 'Bind existing destinations', starterBindings);
    expect(result).toMatchObject({
      status: 'proposed',
      change: { isDestructive: true, workspaceBindingsDiff: { from: null, to: starterBindings } },
    });
    expect((await sdk.schema()).workspaceBindings.current).toBeNull();
    if (!result.change) throw new Error('missing binding proposal');
    expect((await admin.decideSchemaChange(result.change.id, 'approve')).status).toBe('applied');
    expect((await sdk.schema()).workspaceBindings.current?.conversation.notes.name).toBe('notes');
  });

  it('refuses to approve a binding when another field takes the reviewed name', async () => {
    const { sdk, admin } = await fixture('Renamed binding target', 'starter');
    const fields: SchemaOperation[] = ['nextNotes', 'otherNotes'].map((name) => ({
      op: 'create_field',
      object: 'conversation',
      field: { name, label: name, type: 'text' },
    }));
    expect((await admin.proposeSchemaChange(fields)).status).toBe('applied');
    const proposal = await sdk.proposeSchemaChange([], 'Use the next notes field', {
      ...starterBindings,
      conversation: { object: 'conversation', notes: 'nextNotes' },
    });
    if (!proposal.change) throw new Error('missing binding proposal');
    expect(
      (
        await admin.proposeSchemaChange([
          { op: 'rename_field', object: 'conversation', field: 'nextNotes', name: 'previousNotes' },
          { op: 'rename_field', object: 'conversation', field: 'otherNotes', name: 'nextNotes' },
        ])
      ).status,
    ).toBe('applied');
    expect(await admin.decideSchemaChange(proposal.change.id, 'approve')).toMatchObject({
      status: 'failed',
      change: { issues: [{ path: 'workspaceBindings', requirement: 'reviewed_identity' }] },
    });
    expect((await sdk.schema()).workspaceBindings.current?.conversation.notes.name).toBe('notes');
  });

  it('keeps the destructive warning when new types replace existing destinations', async () => {
    const { sdk } = await fixture('New destinations', 'sales');
    const result = await sdk.proposeSchemaChange(
      design,
      'Move the workspace destinations',
      bindings,
    );
    expect(result).toMatchObject({ status: 'proposed', change: { isDestructive: true } });
  });

  it('discovers the contract, proposes a clinic through the SDK and commits only on approval', async () => {
    const { app, sdk, admin, keys } = await fixture('Clinic contract');
    const mcp = await app.mcpClient(keys.agent);
    try {
      const before = await sdk.schema();
      expect(before.workspace.initialized).toBe(false);
      expect(before.objects.map((object) => object.nameSingular)).toEqual(['calendarEntry']);
      expect((await sdk.queryRecords('calendarEntry')).records).toEqual([]);
      expect(before.workspaceBindings).toMatchObject({
        current: null,
        requirements: { contact: { label: { types: ['text', 'full_name'] } } },
      });
      const described = await mcp.call<SchemaDescription>('describe_schema');
      expect(described.body.workspaceBindings).toEqual(before.workspaceBindings);
      const invalid = await mcp.call('propose_schema_change', {
        operations: [
          {
            op: 'create_object',
            object: {
              nameSingular: 'company',
              namePlural: 'companies',
              labelSingular: 'Company',
              labelPlural: 'Companies',
              labelField: 'name',
              fields: [{ name: 'name', label: 'Name', type: 'text' }],
            },
          },
        ],
      });
      expect(invalid.isError).toBe(true);
      expect(invalid.body.error.details.issues).toContainEqual(
        expect.objectContaining({
          path: 'workspaceBindings.conversation',
          requirement: 'required',
        }),
      );
      const result = await sdk.proposeSchemaChange(design, 'Clinic setup', bindings);
      expect(result).toMatchObject({
        status: 'proposed',
        schemaVersion: before.workspace.schemaVersion,
        change: {
          workspaceBindings: bindings,
          workspaceBindingsDiff: { from: null, to: bindings },
          isDestructive: false,
        },
      });
      expect((await sdk.schema()).workspace.initialized).toBe(false);
      if (!result.change) throw new Error('missing proposal');
      expect((await admin.decideSchemaChange(result.change.id, 'approve')).status).toBe('applied');
      const ready = await sdk.schema();
      expect(ready.workspace.initialized).toBe(true);
      const current = ready.workspaceBindings.current;
      expect(current).toMatchObject({
        contact: { object: { name: 'patient' }, phones: { name: 'phoneNumbers' } },
        conversation: { object: { name: 'consultation' }, notes: { name: 'visitNotes' } },
      });
      expect(
        (await mcp.call<SchemaDescription>('describe_schema')).body.workspaceBindings.current,
      ).toEqual(current);
      expect(
        (
          await admin.proposeSchemaChange([
            {
              op: 'rename_field',
              object: 'consultation',
              field: 'visitNotes',
              name: 'clinicalNotes',
            },
          ])
        ).status,
      ).toBe('applied');
      expect((await sdk.schema()).workspaceBindings.current?.conversation.notes).toEqual({
        id: current?.conversation.notes.id,
        name: 'clinicalNotes',
      });

      const number = { primary: { number: '+12025550100', countryCode: 'US' } };
      const create = () =>
        app.request('/v1/objects/patient/records', {
          key: keys.agent,
          body: { values: { phoneNumbers: number } },
        });
      const [first, second] = await Promise.all([create(), create()]);
      expect([first.status, second.status]).toEqual([201, 201]);
      expect(first.body.id).not.toEqual(second.body.id);
      const fact = await app.request(`/v1/records/${first.body.id}/facts`, {
        key: keys.agent,
        body: { text: 'Prefers morning appointments.' },
      });
      expect(fact.status, JSON.stringify(fact.body)).toBe(201);
      const updated = await app.request(`/v1/records/${first.body.id}`, {
        method: 'PATCH',
        key: keys.admin,
        body: {
          values: { phoneNumbers: { primary: { number: '+12025550101', countryCode: 'US' } } },
        },
      });
      expect(updated.status, JSON.stringify(updated.body)).toBe(200);
      const remembered = await app.request(`/v1/records/${first.body.id}/facts`, {
        key: keys.agent,
      });
      expect(remembered.body.facts).toContainEqual(
        expect.objectContaining({ content: 'Prefers morning appointments.' }),
      );
    } finally {
      await mcp.close();
    }
  });

  it.each(TEMPLATE_NAMES)('initializes through the bundled %s template', async (name) => {
    const { sdk } = await fixture(`Template ${name}`, name);
    const described = await sdk.schema();
    expect(described.workspace.initialized).toBe(true);
    expect(described.workspaceBindings.current).toMatchObject({
      contact: { object: { name: 'person' } },
      conversation: { object: { name: 'conversation' }, notes: { name: 'notes' } },
    });
  });

  it('serializes rival binding-only approvals and leaves the winning mapping valid', async () => {
    const { sdk, admin } = await fixture('Concurrent approval', 'starter');
    const original = await sdk.schema();
    const prepared = await sdk.proposeSchemaChange(
      ['firstNotes', 'secondNotes'].map((name) => ({
        op: 'create_field',
        object: 'conversation',
        field: { name, label: name, type: 'text' },
      })),
    );
    expect(prepared.status).toBe('applied');
    const rebind = (notes: string) => ({
      contact: { object: 'person', emails: 'emails', phones: 'phones' },
      conversation: { object: 'conversation', notes },
    });
    const [a, b] = await Promise.all(
      ['firstNotes', 'secondNotes'].map((name) =>
        sdk.proposeSchemaChange([], undefined, rebind(name)),
      ),
    );
    if (!a?.change || !b?.change) throw new Error('missing rival proposals');
    expect([a.status, b.status]).toEqual(['proposed', 'proposed']);
    const outcomes = await Promise.all(
      [a, b].map(({ change }) => admin.decideSchemaChange(change?.id ?? '', 'approve')),
    );
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['applied', 'failed']);
    expect(outcomes.find((outcome) => outcome.status === 'failed')?.change?.issues).toContainEqual(
      expect.objectContaining({ requirement: 'reviewed_identity' }),
    );
    const after = await sdk.schema();
    const chosen = after.workspaceBindings.current?.conversation.notes.name;
    expect(['firstNotes', 'secondNotes']).toContain(chosen);
    expect(after.workspace.schemaVersion).toBe(original.workspace.schemaVersion + 2);
    expect((await admin.proposeSchemaChange([], undefined, rebind(chosen ?? ''))).status).toBe(
      'unchanged',
    );
    await expect(
      admin.proposeSchemaChange([
        { op: 'update_field', object: 'conversation', field: chosen ?? '', isNullable: false },
      ]),
    ).rejects.toMatchObject({
      status: 422,
      details: {
        issues: expect.arrayContaining([
          expect.objectContaining({
            path: 'workspaceBindings.conversation.notes',
            requirement: 'nullable',
          }),
        ]),
      },
    });
  });
});
