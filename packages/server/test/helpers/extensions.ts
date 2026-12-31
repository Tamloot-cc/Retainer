import { randomUUID } from 'node:crypto';
import {
  type BindingWriteStamp,
  bindingChoicesSchema,
  defineExtension,
  type ExtensionBinding,
  type ExtensionBindingPlan,
  type ExtensionManifest,
  mergeBindingChoices,
} from '@retainer/extension';
import { checkJobAccount } from '../../src/assignment-runtime/authority.js';
import type { Sql } from '../../src/db/client.js';
import { inWorkspace } from '../../src/db/tx.js';
import { VERSION } from '../../src/version.js';

export function extensionFixture(overrides: Partial<ExtensionManifest> = {}) {
  return defineExtension({
    manifestVersion: 1,
    universalId: randomUUID(),
    name: 'fixture',
    version: '1.0.0',
    description: 'Deterministic fixture',
    packageDigest: 'a'.repeat(64),
    serverRange: `=${VERSION}`,
    runtimeVersion: 'node24',
    protocolVersion: 1,
    execution: 'hosted',
    requestedActor: 'integration',
    scopes: ['read'],
    connection: 'workspace',
    createPeople: 'never',
    onSourceDelete: 'keep',
    settings: {},

    views: [],
    functions: [],
    ...overrides,
  });
}

type NewObject = NonNullable<ExtensionBinding['create']>;
type NewField = NonNullable<ExtensionBinding['fields'][number]['create']>;

export function ownedTestFields(key: string, label: string, fields: NewField[]): ExtensionBinding {
  return {
    key,
    label,
    description: 'Schema for the test extension.',
    class: 'entity',
    access: 'write',
    required: true,
    fields: fields.map((field) => ({
      key: field.name,
      label: field.label,
      description: field.description,
      types: [field.type],
      required: true,
      owned: true,
      create: field,
    })),
  };
}

export function ownedTestObject(object: NewObject): ExtensionBinding {
  return {
    ...ownedTestFields(object.nameSingular, object.labelPlural, object.fields),
    owned: true,
    create: { ...object, fields: [] },
  };
}

export const testCompanyBinding: ExtensionBinding = {
  key: 'company',
  label: 'Companies',
  description: 'Company records submitted by the app.',
  class: 'entity',
  access: 'write',
  required: true,
  creates: true,
  fields: [
    {
      description: 'Fixture description.',
      key: 'name',
      label: 'Name',
      types: ['text'],
      required: true,
    },
    {
      description: 'Fixture description.',
      key: 'externalKey',
      label: 'External key',
      types: ['text'],
      required: false,
      lookup: true,
      create: {
        description: 'Fixture description.',
        universalId: randomUUID(),
        name: 'externalKey',
        label: 'External key',
        type: 'text',
        isUnique: true,
      },
    },
    {
      description: 'Fixture description.',
      key: 'attachments',
      label: 'Attachments',
      types: ['files'],
      required: false,
      create: {
        description: 'Fixture description.',
        universalId: randomUUID(),
        name: 'attachments',
        label: 'Attachments',
        type: 'files',
      },
    },
  ],
};

export function bindingStamp(plan: ExtensionBindingPlan, key: string): BindingWriteStamp {
  const binding = plan.bindings[key];
  const object = binding?.objects[0];
  if (!object || !binding) throw new Error(`Missing fixture binding ${key}`);
  return {
    bindings_revision: plan.bindings_revision,
    objectId: object.id,
    fieldIds: Object.fromEntries(
      Object.values(binding.fields).map((field) => [field.name, field.id]),
    ),
  };
}

type Requester = {
  request: (
    path: string,
    options: { key?: string; body?: unknown; headers?: Record<string, string> },
  ) => Promise<{ status: number; body: any }>;
};

/**
 * Installs a release that has a `configure` function, in its two steps
 * (configure spec 4): approve access, which queues `configure`, then review
 * the bindings and turn it on. Returns the turned-on installation.
 */
export async function installReviewed(
  app: Requester,
  key: string,
  input: { bindings?: unknown; [field: string]: unknown },
) {
  const { bindings, ...defaults } = input;
  const preview = await app.request('/v1/extensions/preview', { key, body: defaults });
  if (preview.status !== 200) throw new Error(JSON.stringify(preview.body));
  const selected = {
    ...input,
    bindings: mergeBindingChoices(
      preview.body.bindings,
      bindings === undefined ? undefined : bindingChoicesSchema.parse(bindings),
    ),
  };
  const reviewed = await app.request('/v1/extensions/preview', { key, body: selected });
  const installed = await app.request('/v1/extensions', {
    key,
    body: { ...selected, planDigest: reviewed.body.planDigest },
    headers: { 'Idempotency-Key': randomUUID() },
  });
  if (installed.status !== 201) throw new Error(JSON.stringify(installed.body));
  return installed.body as { id: string; [field: string]: unknown };
}

/** Whether Jobs may read through an installation, or through one member's connection. */
export function usableByJobs(
  sql: Sql,
  workspaceId: string,
  installationId: string,
  connectionId: string | null = null,
) {
  return inWorkspace(sql, workspaceId, async (tx) => {
    const [row] = await tx<
      { registration_id: string; owner_id: string | null; generation: number | null }[]
    >`select i.registration_id,c.owner_id,c.generation from extension_installations i
      left join extension_connections c on c.installation_id=i.id and c.id=${connectionId}
      where i.id=${installationId}`;
    if (!row) throw new Error('installation missing');
    return checkJobAccount(
      tx,
      workspaceId,
      {
        provider: 'fixture',
        installationId,
        registrationId: row.registration_id,
        connectionId,
        ownerId: row.owner_id,
        generation: row.generation,
      },
      'read',
    );
  });
}
