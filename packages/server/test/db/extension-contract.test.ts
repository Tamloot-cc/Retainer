import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { defineExtension, executionResultSchema, type Invocation } from '@retainer/extension';
import { generateKeyPair } from 'jose';
import { expect, it } from 'vitest';
import { execute, FIXTURE_FUNCTION_ID, FIXTURE_INSTALL_ID } from '../../../runner/src/registry.js';
import { TREG } from '../../../runner/src/treg-contract.js';
import { inWorkspace } from '../../src/db/tx.js';
import { RunTokens } from '../../src/extension-runtime/tokens.js';
import { autoUpgradeDue, upgradeTargets } from '../../src/extensions/auto-upgrade.js';
import { ExtensionCatalog, hash, type ReviewedRelease } from '../../src/extensions/catalog.js';
import { EXTENSION_COMPATIBILITY, parseExtensionCompatibility } from '../../src/version.js';
import {
  type ExecutionDriver,
  ExecutionRegistry,
  ExtensionExecutor,
} from '../../src/worker/extensions.js';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { extensionFixture, testCompanyBinding } from '../helpers/extensions.js';

const db = useTestDatabase();
const origin = 'https://retainer.test';
const currentVersion = '5.0.0';
const candidateVersion = '6.0.0';
const host = (version: string, retained: Record<string, number> = {}, contracts = [1]) =>
  parseExtensionCompatibility({
    version,
    extensionRuntimeContracts: contracts,
    extensionRetainedContracts: retained,
  });

async function tokens() {
  const pair = await generateKeyPair('EdDSA');
  return new RunTokens({
    issuer: origin,
    keyId: 'test',
    signingKey: pair.privateKey,
    verificationKey: pair.publicKey,
  });
}

const reviewed = (manifest: ReviewedRelease['manifest']): ReviewedRelease => ({
  manifest,
  actorCeiling: manifest.requestedActor,
  runtimeEnabled: true,
});

function executor(
  app: ReturnType<typeof startTestApp>,
  catalog: ExtensionCatalog,
  runTokens: RunTokens,
  driver: ExecutionDriver,
) {
  const runnable = catalog.runnable();
  return new ExtensionExecutor({
    sql: app.sql,
    discoverySql: db.owner,
    catalog,
    registry: new ExecutionRegistry(
      runnable.flatMap(({ manifest, digest }) =>
        manifest.functions.map((fn) => ({
          registrationId: manifest.universalId,
          releaseDigest: digest,
          functionId: fn.universalId,
          handlerDigest: fn.handlerDigest,
          packageDigest: manifest.packageDigest,
          runtimeVersion: 'node24' as const,
          driverTarget: 'fixture',
        })),
      ),
    ),
    tokens: runTokens,
    activation: new Set(runnable.map((release) => release.digest)),
    driver,
    apiOrigin: origin,
    owner: randomUUID(),
  });
}

function appFor(catalog: ExtensionCatalog, runTokens: RunTokens) {
  return startTestApp(db, {
    extensionCatalog: catalog,
    extensionActivation: new Set(catalog.runnable().map((release) => release.digest)),
    runTokens,
  });
}

async function install(
  app: ReturnType<typeof startTestApp>,
  key: string,
  manifest: ReviewedRelease['manifest'],
  settings: object = {},
) {
  const input = { registrationId: manifest.universalId, version: manifest.version, settings };
  const preview = await app.request('/v1/extensions/preview', { key, body: input });
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  const result = await app.request('/v1/extensions', {
    key,
    body: { ...input, planDigest: preview.body.planDigest },
    headers: { 'Idempotency-Key': randomUUID() },
  });
  expect(result.status, JSON.stringify(result.body)).toBe(201);
  return result.body.id as string;
}

async function runQueued(
  executor: ExtensionExecutor,
  workspace: string,
  installation: string,
  trigger: string,
) {
  const [job] = await db.owner<{ id: string }[]>`
    select id from extension_jobs where installation_id=${installation}
      and trigger_kind=${trigger} and status='queued' order by created_at,id limit 1`;
  if (!job) throw new Error(`No ${trigger} job`);
  const claimed = await executor.queue.claim(workspace, job.id, 'contract-rehearsal');
  if (!claimed) throw new Error('Job was not claimed');
  await executor.execute(claimed);
  const [result] = await db.owner`select status,code,output from extension_jobs where id=${job.id}`;
  expect(result?.status, JSON.stringify(result)).toBe('succeeded');
  return result;
}

it('runs a pinned legacy release and new contract independently of server version and keeps its approvals', async () => {
  const old = extensionFixture({
    serverRange: '=5.0.0',
    scopes: ['read', 'write'],
    bindings: [testCompanyBinding],
    settings: {
      enabled: {
        type: 'boolean',
        label: 'Enabled',
        required: true,
        secret: false,
        reconnect: false,
      },
    },
    functions: [
      {
        universalId: FIXTURE_INSTALL_ID,
        name: 'setup',
        description: 'Queue fixture',
        handlerDigest: 'b'.repeat(64),
        timeoutSeconds: 120,
        trigger: { kind: 'install' },
        inputSchema: { type: 'object', additionalProperties: false },
      },
      {
        universalId: FIXTURE_FUNCTION_ID,
        name: 'sync',
        description: 'Write a company',
        handlerDigest: 'b'.repeat(64),
        timeoutSeconds: 120,
        trigger: { kind: 'job' },
        inputSchema: {
          type: 'object',
          properties: { sourceId: { type: 'string' }, name: { type: 'string' } },
          required: ['sourceId', 'name'],
          additionalProperties: false,
        },
      },
    ],
  });
  const { serverRange: _, ...base } = old;
  const next = defineExtension({ ...base, version: '2.0.0', runtimeContract: 1 });
  const unsupported = defineExtension({ ...base, version: '3.0.0', runtimeContract: 2 });
  const oldDigest = hash(old),
    nextDigest = hash(next);
  const runTokens = await tokens();
  const original = new ExtensionCatalog([reviewed(old)], {}, host(currentVersion));
  const before = appFor(original, runTokens);
  const { workspace, keys } = await before.setupWorkspace(
    { name: 'Contract fixture' },
    { admin: { actor: { type: 'user', id: 'admin' }, scopes: ['admin'] } },
  );
  const observed: Invocation[] = [];
  const driver = (app: ReturnType<typeof startTestApp>): ExecutionDriver => ({
    invoke: async (_target, invocation, signal) => {
      observed.push(invocation);
      // A run's token cannot administer the workspace, even when its normal bound write succeeds.
      const denied = await app.request('/v1/extensions/preview', {
        key: invocation.runToken,
        body: {
          registrationId: old.universalId,
          version: old.version,
          settings: { enabled: true },
        },
      });
      expect(denied.status).toBe(403);
      return execute(invocation, signal, app.inProcessFetch);
    },
  });
  const id = await install(before, keys.admin, old, { enabled: true });
  const first = executor(before, original, runTokens, driver(before));
  await runQueued(first, workspace.id, id, 'install');
  await runQueued(first, workspace.id, id, 'job');
  await db.owner`update extension_installations set upgrade_held_digest=${nextDigest},
    upgrade_held_reason='downgraded' where id=${id}`;
  const snapshot = async () =>
    (
      await db.owner`select release_digest,version,settings,bindings,
    granted_actor,granted_scopes,granted_uses,generation,grant_generation,upgrade_held_digest,
    upgrade_held_reason from extension_installations where id=${id}`
    )[0];
  const pinned = await snapshot();
  const candidate = new ExtensionCatalog(
    [reviewed(old), reviewed(next), reviewed(unsupported)],
    {},
    host(candidateVersion, { [oldDigest]: 1 }),
  );
  expect(candidate.runnable().map((r) => r.digest)).toEqual([oldDigest, nextDigest]);
  expect(candidate.list().map((r) => r.digest)).toEqual([nextDigest]);
  expect(candidate.isRetainedOnly(oldDigest)).toBe(true);
  expect(() => candidate.get(unsupported.universalId, unsupported.version)).toThrow('support');
  const [target] = upgradeTargets(candidate.list(), () => true);
  expect(target?.digest).toBe(nextDigest);
  if (!target) throw new Error('Missing selectable target');
  expect(
    autoUpgradeDue(
      {
        registration_id: old.universalId,
        release_digest: oldDigest,
        version: old.version,
        state: 'active',
        upgrade_held_digest: nextDigest,
      },
      target,
    ),
  ).toBe(false);
  const after = appFor(candidate, runTokens);
  const second = executor(after, candidate, runTokens, driver(after));
  await second.queue.enqueue(workspace.id, id, {
    functionId: FIXTURE_FUNCTION_ID,
    input: { sourceId: 'after', name: 'After server bump' },
    dedupeKey: 'after-bump',
  });
  await runQueued(second, workspace.id, id, 'job');
  expect(await snapshot()).toEqual(pinned);
  expect(observed.at(-1)?.releaseDigest).toBe(oldDigest);
  expect(observed.at(-1)?.bindings).toEqual(observed[1]?.bindings);
  const other = await after.setupWorkspace(
    { name: 'New contract installation' },
    { admin: { actor: { type: 'user', id: 'admin' }, scopes: ['admin'] } },
  );
  const retired = await after.request('/v1/extensions/preview', {
    key: other.keys.admin,
    body: { registrationId: old.universalId, version: old.version, settings: { enabled: true } },
  });
  expect(retired.body.error.code).toBe('release_retired');
  const newId = await install(after, other.keys.admin, next, { enabled: true });
  await runQueued(second, other.workspace.id, newId, 'install');
  await runQueued(second, other.workspace.id, newId, 'job');
  expect(observed.at(-1)?.releaseDigest).toBe(nextDigest);
  const unavailable = new ExtensionCatalog([reviewed(next)], {}, host(candidateVersion, {}, [2]));
  const blocked = executor(after, unavailable, runTokens, driver(after));
  await expect(
    blocked.queue.enqueue(other.workspace.id, newId, {
      functionId: FIXTURE_FUNCTION_ID,
      input: { sourceId: 'blocked', name: 'Blocked' },
      dedupeKey: 'blocked',
    }),
  ).rejects.toMatchObject({ code: 'incompatible_runtime' });
  const uninstall = await after.request(`/v1/extensions/${id}/uninstall`, {
    key: keys.admin,
    method: 'POST',
  });
  expect(uninstall.status).toBe(200);
  expect(uninstall.body.state).toBe('uninstalling');
  await runQueued(second, workspace.id, id, 'uninstall');
  expect((await after.request(`/v1/extensions/${id}`, { key: keys.admin })).body.state).toBe(
    'uninstalled',
  );
});

// Public CI exercises the same manifest and runner implementation. To certify the
// deployed immutable archive, point this test at its extracted Node 24 runner.
const retainedRunner = process.env.RETAINER_RETAINED_TREG_RUNNER;
const retainedNode = process.env.RETAINER_CONTRACT_NODE ?? process.execPath;
const retainedDigest = '697e0da411552da1f75997ce1d3b25eaafbc024aefc22fb015ded0623ac14dba';

function invokeRetained(invocation: Invocation, signal: AbortSignal) {
  if (!retainedRunner) throw new Error('Missing retained runner');
  return new Promise<ReturnType<typeof executionResultSchema.parse>>((resolve, reject) => {
    const child = spawn(retainedNode, [retainedRunner], {
      env: { PATH: process.env.PATH, TREG_TOKEN: 'contract-fixture' },
      signal,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      output += chunk;
    });
    child.on('error', reject);
    child.on('close', (status) => {
      try {
        if (status !== 0) throw new Error(`Retained runner exited ${status}`);
        resolve(executionResultSchema.parse(JSON.parse(output)));
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(JSON.stringify(invocation));
  });
}

it('dispatches the exact reviewed Treg manifest before and after a server-only bump', async () => {
  const manifest = defineExtension(
    JSON.parse(
      readFileSync(
        new URL('../../../../scripts/fixtures/retained-treg-manifest.json', import.meta.url),
        'utf8',
      ),
    ),
  );
  expect(hash(manifest)).toBe(retainedDigest);
  expect(EXTENSION_COMPATIBILITY.extensionRetainedContracts[retainedDigest]).toBe(1);
  const catalogAt = (version: string) =>
    new ExtensionCatalog([reviewed(manifest)], {}, host(version, { [retainedDigest]: 1 }));
  const runTokens = await tokens();
  const original = catalogAt(currentVersion);
  const before = appFor(original, runTokens);
  const { workspace, keys } = await before.setupWorkspace(
    { name: 'Retained Treg rehearsal' },
    { admin: { actor: { type: 'user', id: 'admin' }, scopes: ['admin'] } },
  );
  const id = await install(before, keys.admin, manifest);
  const driver: ExecutionDriver = {
    invoke: async (_target, invocation, signal) => {
      expect(invocation.releaseDigest).toBe(retainedDigest);
      if (retainedRunner) return invokeRetained(invocation, signal);
      const previous = process.env.TREG_TOKEN;
      process.env.TREG_TOKEN = 'contract-fixture';
      try {
        return await execute(invocation, signal);
      } finally {
        if (previous === undefined) delete process.env.TREG_TOKEN;
        else process.env.TREG_TOKEN = previous;
      }
    },
  };
  const first = executor(before, original, runTokens, driver);
  await runQueued(first, workspace.id, id, 'install');
  const find = async (worker: ExtensionExecutor, dedupeKey: string) => {
    await inWorkspace(before.sql, workspace.id, (tx) =>
      worker.queue.enqueueTool(tx, workspace.id, {
        installationId: id,
        functionId: TREG.find,
        input: { query: '' }, // The runner uses its immutable offline catalog; no provider call.
        dedupeKey,
        cause: [],
        depth: 0,
        expiresAt: new Date(Date.now() + 60000),
      }),
    );
    return (await runQueued(worker, workspace.id, id, 'tool'))?.output;
  };
  const oldOutput = await find(first, 'before');
  expect(oldOutput.tools.length).toBeGreaterThan(0);
  const candidate = catalogAt(candidateVersion);
  expect(candidate.isRetainedOnly(retainedDigest)).toBe(true);
  expect(candidate.list()).toEqual([]);
  const after = appFor(candidate, runTokens);
  const second = executor(after, candidate, runTokens, driver);
  expect(await find(second, 'after')).toEqual(oldOutput);
  expect(
    (await after.request(`/v1/extensions/${id}`, { key: keys.admin })).body.releaseDigest,
  ).toBe(retainedDigest);
});
