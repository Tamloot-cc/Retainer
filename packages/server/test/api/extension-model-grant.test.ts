import { randomUUID } from 'node:crypto';
import { type ExtensionManifest, type Invocation, MODEL_USE_NOTICE } from '@retainer/extension';
import { beforeAll, describe, expect, it } from 'vitest';
import { ExtensionQueue } from '../../src/extension-runtime/queue.js';
import type { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog, hash } from '../../src/extensions/catalog.js';
import { Extensions } from '../../src/extensions/service.js';
import { ExecutionRegistry, ExtensionExecutor } from '../../src/worker/extensions.js';
import { startTestApp, type TestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';
import { extensionFixture } from '../helpers/extensions.js';
import {
  claimRun,
  fakeAnthropic,
  installModelRelease,
  modelFunction,
  modelRelease,
  PICK,
  PLAIN,
  testRunTokens,
  type Upstream,
} from '../helpers/model.js';

// Model calls spec 3.1, 3.2 and 7 (grant and tokens, configure): model use is
// access an admin approves, and only a function that declares it on an
// installation granted it gets a model token.
const db = useTestDatabase();
const CONFIGURE = '7a2e7c81-3d4f-4e5a-8b6c-7d8e9fa0b123';

const single = modelRelease();
/** A release with configure: access is approved first, uses included. */
const withConfigure = (version: string, configureUses: boolean, pickUses = true) =>
  extensionFixture({
    universalId: '9b4a9ea3-5f6b-4a7c-9d8e-9fa0b1c2d345',
    version,
    requestedActor: 'agent',
    scopes: ['read', 'write'],
    settings: {
      enabled: {
        type: 'boolean',
        label: 'Enabled',
        secret: false,
        required: true,
        reconnect: false,
      },
    },
    functions: [
      modelFunction(CONFIGURE, 'configure', {
        trigger: { kind: 'configure' },
        scopes: ['read'],
        ...(configureUses ? { uses: ['model'] } : {}),
      }),
      modelFunction(PICK, 'pick', pickUses ? { uses: ['model'] } : {}),
    ],
  });
const configured = withConfigure('1.0.0', true);
const plainV1 = extensionFixture({
  ...single,
  universalId: 'ac5bafb4-6a7c-4b8d-8e9f-a0b1c2d3e456',
  functions: [modelFunction(PICK, 'pick'), modelFunction(PLAIN, 'plain')],
});
const modelV2 = extensionFixture({ ...plainV1, version: '2.0.0', functions: single.functions });
const agentV2 = extensionFixture({
  ...single,
  version: '2.0.0',
  functions: [
    modelFunction(PICK, 'pick', { uses: ['model'] }),
    modelFunction(PLAIN, 'plain', { uses: ['agent'], agent: { tools: ['retainer.read'] } }),
  ],
  settings: configured.settings,
});
const releases = [single, configured, plainV1, modelV2, agentV2];
const catalog = new ExtensionCatalog(
  releases.map((manifest) => ({ manifest, actorCeiling: 'agent' as const, runtimeEnabled: true })),
);
const digestOf = (manifest: ExtensionManifest) =>
  catalog.get(manifest.universalId, manifest.version).digest;
let t: TestApp, tokens: RunTokens, upstream: Upstream;
beforeAll(async () => {
  upstream = await fakeAnthropic();
  ({ tokens } = await testRunTokens());
  t = startTestApp(db, {
    extensionCatalog: catalog,
    runTokens: tokens,
    extensionActivation: new Set(catalog.list().map((r) => r.digest)),
    model: { apiKey: 'sk-test', upstream: upstream.origin },
  });
});

async function workspace() {
  return t.setupWorkspace(
    { name: `Model grant ${randomUUID()}` },
    { admin: { actor: { type: 'user', id: 'admin' }, scopes: ['admin'] } },
  );
}
async function approve(key: string, body: Record<string, unknown>) {
  const preview = await t.request('/v1/extensions/preview', { key, body });
  expect(preview.status).toBe(200);
  const committed = await t.request('/v1/extensions', {
    key,
    body: { ...body, planDigest: preview.body.planDigest },
    headers: { 'Idempotency-Key': randomUUID() },
  });
  expect(committed.status).toBe(201);
  return { preview: preview.body, installation: committed.body };
}
const installation = async (id: string) =>
  (
    await db.owner<{ granted_uses: string[]; state: string }[]>`
    select granted_uses,state from extension_installations where id=${id}`
  )[0];
async function claimConfigure(workspaceId: string, id: string, digest?: string) {
  const [row] = await db.owner`select id from extension_jobs where installation_id=${id}
    and status='queued' and trigger_kind='configure' ${digest ? db.owner`and release_digest=${digest}` : db.owner``}
    order by id desc limit 1`;
  if (!row) throw new Error('configure job missing');
  const job = await new ExtensionQueue(t.sql, catalog.runtime).claim(
    workspaceId,
    row.id,
    randomUUID(),
  );
  if (!job) throw new Error('claim failed');
  return job;
}
const callModel = (token: string) =>
  t.app.request('http://retainer.test/v1/extensions/runtime/model/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': token, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 10, messages: [] }),
  });

describe('access preview and approval', () => {
  it('lists the uses with the access, says what model use means, and stores the grant', async () => {
    const { preview, id } = await installModelRelease(t, db, single);
    expect(preview.grants).toEqual({ actor: 'agent', scopes: ['read', 'write'], uses: ['model'] });
    // A plain note with the access, not a warning.
    expect(preview.notices).toContain(MODEL_USE_NOTICE);
    expect(preview.warnings.join(' ')).not.toContain('Anthropic');
    expect((await installation(id))?.granted_uses).toEqual(['model']);
    const read = await t.request(`/v1/extensions/${id}`, {
      key: (await workspace()).keys.admin,
    });
    // Another workspace can't see it; its own admin sees grantedUses.
    expect(read.status).toBe(404);
  });

  it('requires a new preview for an install planned before the AI disclosure changed', async () => {
    const { workspace: ws, keys } = await workspace();
    const body = { registrationId: single.universalId, version: single.version, settings: {} };
    const { body: preview } = await t.request('/v1/extensions/preview', { key: keys.admin, body });
    const legacyPlan = {
      workspace: ws.id,
      schema: preview.schemaVersion,
      generation: 0,
      release: digestOf(single),
      settings: {},
      settingsRevision: 0,
      secretRefs: {},
      operation: 'install',
      runtimeReady: true,
      reconnect: false,
      replaceSourceAccount: false,
      views: [],
      currentGrants: null,
      uses: ['model'],
    };
    expect(preview.planDigest).toBe(hash({ ...legacyPlan, aiNotice: MODEL_USE_NOTICE }));
    const legacyDigest = hash(legacyPlan);
    const stale = await t.request('/v1/extensions', {
      key: keys.admin,
      body: { ...body, planDigest: legacyDigest },
      headers: { 'Idempotency-Key': randomUUID() },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('stale_plan');
    await approve(keys.admin, body);
  });

  it('a release without model use lists none and shows no notice', async () => {
    const { preview, id } = await installModelRelease(t, db, plainV1);
    expect(preview.grants.uses).toEqual([]);
    expect(preview.notices.join(' ')).not.toContain('Anthropic');
    expect((await installation(id))?.granted_uses).toEqual([]);
  });

  it('runs configure with model access after setup completes', async () => {
    const { workspace: ws, keys } = await workspace();
    const body = {
      registrationId: configured.universalId,
      version: '1.0.0',
      settings: { enabled: true },
    };
    const { preview, installation: created } = await approve(keys.admin, body);
    expect(preview.grants).toEqual({ actor: 'agent', scopes: configured.scopes, uses: ['model'] });
    // Said at access approval, before configure calls the model.
    expect(preview.notices).toContain(MODEL_USE_NOTICE);
    expect(preview.warnings).toEqual([]);
    expect(created.state).toBe('installing');
    const queue = new ExtensionQueue(t.sql, catalog.runtime);
    const [pending] =
      await db.owner`select id from extension_jobs where installation_id=${created.id} and trigger_kind='install'`;
    const setup = await queue.claim(ws.id, pending?.id, randomUUID());
    if (!setup) throw new Error('setup missing');
    await queue.complete(setup, { status: 'succeeded' });
    expect(created.grantedUses).toEqual(['model']);
    const job = await claimConfigure(ws.id, created.id);
    expect(job.scopes).toEqual(['read']);
    expect(job.uses).toEqual(['model']);
    const response = await callModel(await tokens.issueModel(job));
    expect(response.status).toBe(200);
    await response.text();
  });

  it("a preview's digest covers the uses: the same plan with different uses is a different plan", async () => {
    const { keys } = await workspace();
    const a = await t.request('/v1/extensions/preview', {
      key: keys.admin,
      body: { registrationId: plainV1.universalId, version: '1.0.0', settings: {} },
    });
    const b = await t.request('/v1/extensions/preview', {
      key: keys.admin,
      body: { registrationId: plainV1.universalId, version: '2.0.0', settings: {} },
    });
    expect(a.body.grants.uses).toEqual([]);
    expect(b.body.grants.uses).toEqual(['model']);
    expect(a.body.planDigest).not.toBe(b.body.planDigest);
  });
});

describe('model tokens per run', () => {
  it('only a function that declares model, on an installation granted it, gets a token', async () => {
    const { workspace: ws, id } = await installModelRelease(t, db, single);
    const pick = await claimRun(t, catalog, ws, id, PICK);
    expect(pick.uses).toEqual(['model']);
    await db.owner`update extension_jobs set status='succeeded',lease_until=null where id=${pick.jobId}`;
    const plain = await claimRun(t, catalog, ws, id, PLAIN);
    expect(plain.uses).toEqual([]);
    await expect(tokens.issueModel(plain)).rejects.toMatchObject({ code: 'forbidden' });
    await db.owner`update extension_jobs set status='succeeded',lease_until=null where id=${plain.jobId}`;
    // A grant without model: the declaring function gets nothing.
    await db.owner`update extension_installations set granted_uses='[]' where id=${id}`;
    const ungranted = await claimRun(t, catalog, ws, id, PICK);
    expect(ungranted.uses).toEqual([]);
  });

  it('the coordinator puts { origin, token } in the invocation only for those runs', async () => {
    const { workspace: ws, id } = await installModelRelease(t, db, single);
    const digest = digestOf(single);
    const invocations: Invocation[] = [];
    const executor = (modelOrigin?: string) =>
      new ExtensionExecutor({
        sql: t.sql,
        discoverySql: db.owner,
        catalog,
        registry: new ExecutionRegistry(
          [PICK, PLAIN].map((functionId) => ({
            registrationId: single.universalId,
            releaseDigest: digest,
            functionId,
            handlerDigest: 'b'.repeat(64),
            packageDigest: single.packageDigest,
            runtimeVersion: 'node24' as const,
            driverTarget: 'test',
          })),
        ),
        tokens,
        driver: {
          invoke: async (_executable, invocation) => {
            invocations.push(invocation);
            return { status: 'succeeded' };
          },
        },
        apiOrigin: 'https://api.retainer.test/',
        ...(modelOrigin ? { modelOrigin } : {}),
        owner: 'test-executor',
      });
    await executor().execute(await claimRun(t, catalog, ws, id, PICK));
    await executor().execute(await claimRun(t, catalog, ws, id, PLAIN));
    await executor('https://model.retainer.test/').execute(
      await claimRun(t, catalog, ws, id, PICK),
    );
    const [pick, plain, hosted] = invocations;
    expect(pick?.model?.origin).toBe('https://api.retainer.test/v1/extensions/runtime/model');
    expect(await tokens.verifyModel(pick?.model?.token ?? '')).toMatchObject({
      kind: 'model',
      workspaceId: ws,
      installationId: id,
      functionId: PICK,
      jobId: pick?.runId,
      attempt: pick?.attempt,
    });
    expect(plain?.model).toBeUndefined();
    expect(hosted?.model?.origin).toBe('https://model.retainer.test/');
  });
});

describe('upgrades', () => {
  it.each([
    { use: 'model', installed: plainV1, target: modelV2, currentUses: [], inputKeys: [] },
    {
      use: 'agent',
      installed: single,
      target: agentV2,
      currentUses: ['model'],
      inputKeys: ['enabled'],
    },
  ])(
    'holds an update that adds $use access until an admin applies it',
    async ({ use, installed, target, currentUses, inputKeys }) => {
      const { workspace: ws, id, key } = await installModelRelease(t, db, installed);
      const extensions = new Extensions(t.sql, catalog, undefined, new Set(releases.map(digestOf)));
      const digest = digestOf(target);
      expect(await extensions.autoUpgrade(ws, id)).toBe('held');
      expect(await extensions.autoUpgrade(ws, id)).toBe('skipped');
      expect(await installation(id)).toEqual({ state: 'active', granted_uses: currentUses });
      const path = `/v1/extensions/${id}`;
      const before = await t.request(path, { key });
      expect(before.body.availableUpgrade).toEqual({
        version: target.version,
        digest,
        reason: 'ai_review_required',
        ...(inputKeys.length ? { inputKeys } : {}),
      });
      const approved = await t.request(`${path}/upgrade`, {
        key,
        body: {
          releaseDigest: digest,
          ...(inputKeys.length ? { settings: { enabled: true } } : {}),
        },
      });
      expect(approved.status).toBe(200);
      expect((await installation(id))?.granted_uses).toEqual([...currentUses, use]);
    },
  );
});
