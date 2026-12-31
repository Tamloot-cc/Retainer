import { randomUUID } from 'node:crypto';
import { GRANOLA } from '@retainer/runner/granola-contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { useTestDatabase } from '../helpers/db.js';
import { granolaFixture } from '../helpers/granola.js';

const db = useTestDatabase();
let granola: Awaited<ReturnType<typeof granolaFixture>>;
beforeAll(async () => {
  granola = await granolaFixture(db);
});
afterAll(() => granola.close());
const setup: Awaited<ReturnType<typeof granolaFixture>>['setup'] = (...args) =>
  granola.setup(...args);

describe('Granola provider fixture through real API, RLS Postgres and file byte storage', () => {
  it('keeps HTTP 202 for authenticated Granola callbacks and replays', async () => {
    const h = await setup(true);
    expect((await h.drain()).every((result) => result.status === 'succeeded')).toBe(true);
    expect((await h.deliver()).map((response) => response.status)).toEqual([202, 202]);
    expect(
      await db.owner`select id from extension_jobs where installation_id=${h.id}
      and dedupe_key like 'webhook:%'`,
    ).toHaveLength(1);
  });

  it('imports history, stores complete transcripts as files and content, preserves edits and reports unavailable notes without deleting evidence', async () => {
    const h = await setup();
    expect(await h.drain()).toEqual([
      { status: 'succeeded' },
      { status: 'succeeded' },
      { status: 'succeeded' },
    ]);
    const initial =
      await db.owner`select r.id,r.event_id,r.content_digest from source_revisions r where r.workspace_id=${h.workspace.id}`;
    expect(initial).toHaveLength(1);
    const [counts] =
      await db.owner`select count(*)::int as count from records where workspace_id=${h.workspace.id} and deleted_at is null and object_type_id in (select id from object_types where workspace_id=${h.workspace.id} and name_singular='person')`;
    expect(counts?.count).toBe(0);
    const [file] =
      await db.owner`select id from files where workspace_id=${h.workspace.id} and state='ready'`;
    const download = await h.app.request(`/v1/files/${file?.id}/download`, {
      key: h.keys.admin,
      method: 'POST',
    });
    expect(download.status).toBe(200);
    expect(await (await fetch(download.body.url)).json()).toMatchObject([
      { text: 'Transcript version 1' },
    ]);
    expect(h.seenApiBodies.join('\n')).not.toContain('MUST NEVER LEAVE PROVIDER');
    // The transcript's text is also the event's content, so agents can read and search it.
    const content = await h.app.request(`/v1/events/${initial[0]?.event_id}/content`, {
      key: h.keys.admin,
    });
    expect(content.body.parts.map((part: { text: string }) => part.text)).toEqual([
      'Owner: Transcript version 1',
    ]);
    expect(h.seenApiBodies.join('\n')).not.toContain('NEVER-FETCH');
    const status = await h.app.request(`/v1/extensions/${h.id}/source-sync`, { key: h.keys.admin });
    expect(status.body).toMatchObject({ activeScan: null, pendingItems: 0, failedItems: 0 });
    expect(status.body.lastSuccessfulScanAt).toBeTruthy();
    h.setVersion(2);
    expect(await h.sync()).toEqual({ status: 'succeeded' });
    const revisions =
      await db.owner`select event_id from source_revisions where workspace_id=${h.workspace.id}`;
    expect(revisions).toHaveLength(2);
    expect(new Set(revisions.map((r) => r.event_id)).size).toBe(2);
    h.setStatus(404);
    expect(await h.sync()).toMatchObject({ status: 'retry', code: 'provider_note_unavailable' });
    expect(
      (await db.owner`select state from source_items where workspace_id=${h.workspace.id}`)[0]
        ?.state,
    ).toBe('unavailable');
    expect(
      (
        await db.owner`select count(*)::int as count from source_revisions where workspace_id=${h.workspace.id}`
      )[0]?.count,
    ).toBe(2);
    h.setStatus(200);
    expect(await h.sync()).toEqual({ status: 'succeeded' });
    expect(
      (await db.owner`select state from source_items where workspace_id=${h.workspace.id}`)[0]
        ?.state,
    ).toBe('live');
    expect(
      (
        await db.owner`select count(*)::int as count from source_revisions where workspace_id=${h.workspace.id}`
      )[0]?.count,
    ).toBe(2);
    h.setStatus(401);
    expect(await h.sync()).toEqual({ status: 'failed', code: 'provider_unauthorized' });
    expect(
      (await db.owner`select connection_health from extension_installations where id=${h.id}`)[0]
        ?.connection_health,
    ).toBe('needs_reconnect');
  });
  it('reconnects reviewed credentials without duplicating source history, and runs credential-scoped uninstall cleanup', async () => {
    const h = await setup();
    await h.drain();
    const [before] =
      await db.owner`select account_id from source_bindings where installation_id=${h.id}`;
    h.setStatus(401);
    expect(await h.sync()).toMatchObject({ status: 'failed', code: 'provider_unauthorized' });
    const stage = await h.app.request('/v1/extensions/secrets', {
      key: h.keys.admin,
      body: {
        registrationId: GRANOLA.registration,
        version: '1.0.0',
        installationId: h.id,
        name: 'apiKey',
        value: 'rotated-provider-key',
      },
    });
    expect(stage.status).toBe(201);
    const [installation] =
      await db.owner`select settings from extension_installations where id=${h.id}`;
    const input = {
      registrationId: GRANOLA.registration,
      version: '1.0.0',
      installationId: h.id,
      reconnect: true,
      settings: installation?.settings,
      secretRefs: { apiKey: stage.body.pendingSecretId },
    };
    const preview = await h.app.request('/v1/extensions/preview', {
      key: h.keys.admin,
      body: input,
    });
    expect(preview.status).toBe(200);
    const connected = await h.app.request(`/v1/extensions/${h.id}/reconnect`, {
      key: h.keys.admin,
      body: { ...input, planDigest: preview.body.planDigest },
      headers: { 'Idempotency-Key': randomUUID() },
    });
    expect(connected.status).toBe(200);
    expect(
      (await h.app.request(`/v1/extensions/${h.id}/source-sync`, { key: h.keys.admin })).body
        .lastSuccessfulScanAt,
    ).toBeNull();
    h.setCredential('rotated-provider-key');
    h.setStatus(200);
    expect((await h.drain()).every((r) => r.status === 'succeeded')).toBe(true);
    expect(
      (await db.owner`select account_id from source_bindings where installation_id=${h.id}`)[0]
        ?.account_id,
    ).toBe(before?.account_id);
    expect(
      (
        await db.owner`select count(*)::int as count from source_revisions where workspace_id=${h.workspace.id}`
      )[0]?.count,
    ).toBe(1);
    expect(
      (await h.app.request(`/v1/extensions/${h.id}/uninstall`, { key: h.keys.admin, body: {} }))
        .status,
    ).toBe(200);
    expect(await h.drain()).toEqual([{ status: 'succeeded' }]);
    expect(
      (await db.owner`select state from extension_installations where id=${h.id}`)[0]?.state,
    ).toBe('uninstalled');
    expect(
      (
        await db.owner`select count(*)::int as count from source_revisions where workspace_id=${h.workspace.id}`
      )[0]?.count,
    ).toBe(1);
  });
  it('cancels queued source runs when settings change', async () => {
    const h = await setup();
    await h.drain();
    await h.queue.enqueue(h.workspace.id, h.id, {
      functionId: GRANOLA.scan,
      input: {
        scanId: randomUUID(),
        mode: 'created',
        from: '2026-11-10T00:00:00Z',
        through: '2026-11-10T01:00:00Z',
      },
      dedupeKey: randomUUID(),
    });
    expect(
      (
        await db.owner`select count(*)::int as count from extension_jobs where installation_id=${h.id} and status='queued'`
      )[0]?.count,
    ).toBe(1);
    const [installation] =
      await db.owner`select settings,settings_revision,generation,grant_generation from extension_installations where id=${h.id}`;
    const changed = await h.app.request(`/v1/extensions/${h.id}/settings`, {
      key: h.keys.admin,
      method: 'PATCH',
      body: {
        expectedRevision: installation?.settings_revision,
        settings: { ...installation?.settings, backfillDays: 2 },
      },
    });
    expect(changed.status).toBe(200);
    // Settings update in place: the connection stays on and re-runs setup at the
    // new generation, like an upgrade, instead of being disabled.
    expect(changed.body).toMatchObject({
      state: 'upgrading',
      generation: (installation?.generation ?? 0) + 1,
      grantGeneration: installation?.grant_generation,
    });
    expect(
      (
        await db.owner`select count(*)::int as count from extension_jobs where installation_id=${h.id}
          and status in ('queued','running') and trigger_kind<>'install'`
      )[0]?.count,
    ).toBe(0);
    expect(
      (await h.app.request(`/v1/extensions/${h.id}/source-sync`, { key: h.keys.admin })).body
        .lastSuccessfulScanAt,
    ).toBeNull();
    expect(
      (await h.app.request(`/v1/extensions/${h.id}/enable`, { key: h.keys.admin, body: {} }))
        .status,
    ).toBe(200);
    expect((await h.drain()).every((r) => r.status === 'succeeded')).toBe(true);
  });
});
