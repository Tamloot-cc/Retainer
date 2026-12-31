import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeGranola } from '@retainer/runner/granola';
import { GRANOLA, granolaManifest } from '@retainer/runner/granola-contract';
import { verifyWebhook } from '@retainer/runner/webhooks';
import { generateKeyPair } from 'jose';
import { expect } from 'vitest';
import { createApiKey } from '../../src/auth/keys.js';
import { type ClaimedJob, ExtensionQueue } from '../../src/extension-runtime/queue.js';
import { SecretBroker, SecretCipher } from '../../src/extension-runtime/secrets.js';
import { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { createFileServer, LocalFileStorage } from '../../src/file-storage/local.js';
import { Webhooks } from '../../src/webhooks/service.js';
import { ExecutionRegistry } from '../../src/worker/extensions.js';
import { startTestApp } from './app.js';
import type { TestDatabase } from './db.js';

/**
 * Granola's real handler over the real API, with only the provider made up.
 * `setup` installs it in a workspace of its own, or in the one given.
 */
export async function granolaFixture(db: TestDatabase) {
  const directory = await mkdtemp(join(tmpdir(), 'retainer-granola-'));
  const key = randomBytes(32);
  const fileServer = createFileServer({ directory, key });
  await new Promise<void>((r) => fileServer.listen(0, '127.0.0.1', r));
  const address = fileServer.address();
  if (!address || typeof address === 'string') throw new Error('missing byte server');
  const storage = new LocalFileStorage(`http://127.0.0.1:${address.port}`, key);
  const pair = await generateKeyPair('EdDSA');
  const tokens = new RunTokens({
    issuer: 'https://retainer.test',
    keyId: 'granola',
    signingKey: pair.privateKey,
    verificationKey: pair.publicKey,
  });
  const broker = new SecretBroker(
    db.connect({ role: 'retainer_secret_broker' }),
    new SecretCipher('test', new Map([['test', randomBytes(32)]])),
  );
  const close = async () => {
    await new Promise<void>((r) => fileServer.close(() => r()));
    await rm(directory, { recursive: true, force: true });
  };
  async function setup(enableWebhooks = false, workspaceId?: string) {
    const manifest = granolaManifest({
      packageDigest: 'a'.repeat(64),
      handlerDigest: 'b'.repeat(64),
      verifierDigest: 'c'.repeat(64),
      runtimeContract: 1,
    });
    const catalog = new ExtensionCatalog([
      { manifest, actorCeiling: 'integration', runtimeEnabled: true },
    ]);
    const base = startTestApp(db),
      webhooks = new Webhooks({
        sql: base.sql,
        catalog,
        broker,
        registry: new ExecutionRegistry(
          catalog.list().map((release) => ({
            registrationId: GRANOLA.registration,
            releaseDigest: release.digest,
            functionId: GRANOLA.verifier,
            handlerDigest: 'c'.repeat(64),
            packageDigest: manifest.packageDigest,
            runtimeVersion: 'node24',
            driverTarget: 'granola',
          })),
        ),
        publicOrigin: 'https://retainer.test',
        driver: { verify: async (_, input) => verifyWebhook(input) },
      });
    const app = startTestApp(db, {
      extensionCatalog: catalog,
      extensionActivation: new Set(catalog.list().map((r) => r.digest)),
      runTokens: tokens,
      extensionSecrets: broker,
      fileStorage: storage,
      webhooks,
    });
    const admin = { actor: { type: 'user', id: 'admin' } as const, scopes: ['admin' as const] };
    const { workspace, keys } = workspaceId
      ? {
          workspace: { id: workspaceId },
          keys: {
            admin: (
              await createApiKey(db.owner, { workspace: workspaceId, name: 'admin', ...admin })
            ).key,
          },
        }
      : await app.setupWorkspace({ name: `Granola ${randomUUID()}` }, { admin });
    const settings = {
      shareAccessibleNotes: true,
      createPeople: 'never',
      backfillDays: 1,
      webhooks: enableWebhooks,
    };
    const stage = await app.request('/v1/extensions/secrets', {
      key: keys.admin,
      body: {
        registrationId: manifest.universalId,
        version: manifest.version,
        name: 'apiKey',
        value: 'fixture-provider-key',
      },
    });
    expect(stage.status).toBe(201);
    const input = {
      registrationId: manifest.universalId,
      version: manifest.version,
      settings,
      secretRefs: { apiKey: stage.body.pendingSecretId },
    };
    const preview = await app.request('/v1/extensions/preview', { key: keys.admin, body: input });
    expect(preview.status).toBe(200);
    const installed = await app.request('/v1/extensions', {
      key: keys.admin,
      body: { ...input, planDigest: preview.body.planDigest },
      headers: { 'Idempotency-Key': randomUUID() },
    });
    expect(installed.status).toBe(201);
    const id = installed.body.id as string,
      queue = new ExtensionQueue(app.sql, catalog.runtime);
    let providerId = 'not_123456789abcde';
    /** What the meeting that is imported next has in place of the fixture's. */
    let changes: Record<string, unknown> = {};
    let version = 1,
      status = 200,
      expectedKey = 'fixture-provider-key';
    const providerNote = () => ({
      id: providerId,
      title: `Meeting ${version}`,
      owner: { email: 'organizer@example.com', name: 'Owner' },
      created_at: '2026-11-10T08:00:00Z',
      updated_at: `2026-11-10T1${version}:00:00Z`,
      deleted_at: null,
      web_url: 'https://notes.granola.ai/d/fixture',
      summary_text: `Shared summary ${version}`,
      private_notes_text: 'MUST NEVER LEAVE PROVIDER',
      private_notes_markdown: 'MUST NEVER LEAVE PROVIDER',
      attachments: [{ url: 'https://private.example/NEVER-FETCH' }],
      attendees: [{ email: 'attendee@example.com', name: 'Attendee' }],
      calendar_event: {
        organiser: 'organizer@example.com',
        invitees: [{ email: 'attendee@example.com' }],
        scheduled_start_time: '2026-11-10T09:00:00Z',
      },
      transcript: [
        {
          speaker: { source: 'microphone', name: 'Owner' },
          text: `Transcript version ${version}`,
          start_time: '2026-11-10T09:00:00Z',
          end_time: '2026-11-10T09:01:00Z',
        },
      ],
      ...changes,
    });
    const seenApiBodies: string[] = [];
    const signing = randomBytes(32);
    let callback: string | undefined;
    const transport: typeof fetch = async (url, init) => {
      const target = new URL(String(url));
      if (target.origin === 'https://public-api.granola.ai') {
        expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${expectedKey}`);
        if (target.pathname === '/v1/webhook-endpoints') {
          if (init?.method !== 'POST') return Response.json({ webhook_endpoints: [] });
          const body = JSON.parse(String(init.body));
          callback = body.url;
          return Response.json({
            ...body,
            id: 'whe_123456789abcde',
            enabled: true,
            url_redacted: false,
            created_by: null,
            folder_ids: [],
            signing_secret: `whsec_${signing.toString('base64')}`,
          });
        }
        if (target.pathname === '/v1/notes')
          return Response.json({
            notes: [{ id: providerId, updated_at: providerNote().updated_at }],
            hasMore: false,
            cursor: null,
          });
        expect(target.pathname).toBe(`/v1/notes/${providerId}`);
        return status === 200
          ? Response.json(providerNote())
          : Response.json({ sensitive: 'provider failure' }, { status });
      }
      if (target.origin === 'https://retainer.test') {
        if (init?.body) seenApiBodies.push(String(init.body));
        return app.inProcessFetch(url, init);
      }
      // Only the byte URL returned by this API may receive the transcript; no bearer is forwarded.
      expect(target.origin).toBe(new URL(storageOrigin()).origin);
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
      return fetch(url, init);
    };
    function storageOrigin() {
      const a = fileServer.address();
      if (!a || typeof a === 'string') throw new Error('missing address');
      return `http://127.0.0.1:${a.port}`;
    }
    async function execute(job: ClaimedJob) {
      const token = await tokens.issue(app.sql, job, manifest.universalId, job.scopes);
      const result = await executeGranola(
        {
          protocolVersion: 1,
          runId: job.jobId,
          attempt: job.attempt,
          installationId: id,
          releaseDigest: job.releaseDigest,
          functionId: job.functionId,
          input: job.input as any,
          apiOrigin: 'https://retainer.test',
          runToken: token,
          deadline: job.deadline.toISOString(),
        },
        new AbortController().signal,
        transport,
        { pacingMs: 0 },
      );
      await queue.complete(job, result);
      return result;
    }
    async function drain() {
      const results = [];
      for (let i = 0; i < 10; i++) {
        const [next] =
          await db.owner`select id from extension_jobs where installation_id=${id} and status='queued' and available_at<=clock_timestamp() order by created_at,id limit 1`;
        if (!next) return results;
        const run = await queue.claim(workspace.id, next.id, 'granola-fixture');
        if (!run) throw new Error('missing claimed job');
        results.push(await execute(run));
      }
      throw new Error('Granola fixture did not drain bounded queue');
    }
    async function sync() {
      const [item] =
        await db.owner`select s.id from source_items s join source_bindings b on b.account_id=s.account_id where b.installation_id=${id}`;
      const enqueued = await queue.enqueue(workspace.id, id, {
        functionId: GRANOLA.sync,
        input: { sourceItemId: item?.id },
        dedupeKey: randomUUID(),
      });
      const run = await queue.claim(workspace.id, enqueued.id, 'granola-fixture');
      if (!run) throw new Error('missing sync run');
      return execute(run);
    }
    return {
      app,
      id,
      workspace,
      keys,
      queue,
      drain,
      sync,
      seenApiBodies,
      async deliver() {
        const url = callback;
        if (!url) throw new Error('Missing Granola callback');
        const id = randomUUID();
        const timestamp = Math.floor(Date.now() / 1000).toString();
        const body = JSON.stringify({
          event_id: id,
          note_id: providerId,
          event_type: 'note.edited',
          occurred_at: new Date().toISOString(),
        });
        const signature = createHmac('sha256', signing)
          .update(`${id}.${timestamp}.${body}`)
          .digest('base64');
        const send = () =>
          app.inProcessFetch(url, {
            method: 'POST',
            body,
            headers: {
              'webhook-id': id,
              'webhook-timestamp': timestamp,
              'webhook-signature': `v1,${signature}`,
            },
          });
        return Promise.all([send(), send()]);
      },
      setNote: (id: string, note: Record<string, unknown>) => {
        providerId = id;
        changes = note;
      },
      setCredential: (value: string) => {
        expectedKey = value;
      },
      setVersion: (v: number) => {
        version = v;
      },
      setStatus: (v: number) => {
        status = v;
      },
    };
  }
  return { setup, close };
}
