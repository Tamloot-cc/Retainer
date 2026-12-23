import { randomUUID } from 'node:crypto';
import { RESEND_INBOX, resendInboxManifest } from '@retainer/runner/resend-inbox-contract';
import { describe, expect, it } from 'vitest';
import type { Caller } from '../../src/caller.js';
import { inWorkspace } from '../../src/db/tx.js';
import type { AppError } from '../../src/errors.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import {
  BLOCKED_INBOX_NAMES,
  blockedInboxName,
  checkInboxAddress,
  countInboxAddressCheck,
  planInboxAddress,
} from '../../src/extensions/resend-inbox-address.js';
import { startTestApp } from '../helpers/app.js';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();
const DOMAIN = 'inbox.retainer.test';
const PATH = '/v1/extensions/resend-inbox/address';

/** The claim and check rules alone; resend-inbox.test.ts runs setup against a fake Resend. */
function server(inboxDomain: string | null = DOMAIN) {
  const manifest = resendInboxManifest({
    packageDigest: 'a'.repeat(64),
    handlerDigest: 'b'.repeat(64),
    runtimeContract: 1,
  });
  const app = startTestApp(db, {
    extensionCatalog: new ExtensionCatalog([{ manifest, actorCeiling: 'integration' }]),
    inboxDomain: inboxDomain ?? undefined,
  });
  async function workspace(name = `Acme ${randomUUID().slice(0, 8)}`) {
    const made = await app.setupWorkspace(
      { name },
      {
        admin: { actor: { type: 'user', id: 'admin' }, scopes: ['admin'] },
        other: { actor: { type: 'user', id: 'other-admin' }, scopes: ['admin'] },
        editor: { actor: { type: 'user', id: 'editor' }, scopes: ['read', 'write'] },
        agent: { actor: { type: 'agent', id: 'bot' }, scopes: ['read', 'write', 'schema:write'] },
      },
    );
    const body = (address?: string) => ({
      registrationId: RESEND_INBOX.registration,
      version: manifest.version,
      settings: { createPeople: 'never', ...(address === undefined ? {} : { address }) },
    });
    const preview = (address?: string, key = made.keys.admin) =>
      app.request('/v1/extensions/preview', { key, body: body(address) });
    const install = (address: string, planDigest: string) =>
      app.request('/v1/extensions', {
        key: made.keys.admin,
        body: { ...body(address), planDigest },
        headers: { 'Idempotency-Key': randomUUID() },
      });
    const check = (name?: string, key = made.keys.admin) =>
      app.request(name === undefined ? PATH : `${PATH}?name=${encodeURIComponent(name)}`, { key });
    return { ...made, preview, install, check };
  }
  return { ...app, workspace };
}
const unique = () => `acme-${randomUUID().slice(0, 8)}`;

describe('claiming an address', () => {
  it('gives one name to one of two workspaces installing at the same time', async () => {
    const app = server();
    const both = await Promise.all([app.workspace(), app.workspace()]);
    const address = `${unique()}@${DOMAIN}`;
    // Neither preview says a word about the other workspace.
    const previews = await Promise.all(both.map((w) => w.preview(address)));
    expect(previews.map((p) => p.status)).toEqual([200, 200]);
    const [version] = await db.owner<{ schema_version: number }[]>`
      select schema_version from workspaces where id=${both[0]?.workspace.id ?? ''}`;
    const before = version?.schema_version;
    const answers = await Promise.all(
      both.map((w, i) => w.install(address, previews[i]?.body.planDigest)),
    );
    expect(answers.map((a) => a.status).sort()).toEqual([201, 409]);
    const loser = both[answers.findIndex((a) => a.status === 409)];
    expect(answers.find((a) => a.status === 409)?.body.error.code).toBe('address_unavailable');
    const id = loser?.workspace.id ?? '';
    expect(
      await db.owner`select id from extension_installations where workspace_id=${id}`,
    ).toHaveLength(0);
    expect(await db.owner`select id from extension_jobs where workspace_id=${id}`).toHaveLength(0);
    // Installing would have stored a grant and a plan with the installation; nothing changed.
    expect(await db.owner`select schema_version from workspaces where id=${id}`).toEqual([
      { schema_version: before },
    ]);
    // The loser's check now says so, exactly as it does for a blocked name.
    const taken = await loser?.check(address.split('@')[0]);
    const blocked = await loser?.check('billing');
    expect(taken?.body).toEqual({
      domain: DOMAIN,
      address,
      available: false,
      reason: 'unavailable',
    });
    expect(blocked?.body).toEqual({ ...taken?.body, address: `billing@${DOMAIN}` });
  });

  it('deletes the claim with the workspace, not before', async () => {
    const app = server();
    const a = await app.workspace();
    const address = `${unique()}@${DOMAIN}`;
    const plan = await a.preview(address);
    expect((await a.install(address, plan.body.planDigest)).status).toBe(201);
    const held = () => db.owner`select 1 from resend_inbox_addresses
      where name=${address.split('@')[0] ?? ''}`;
    expect(await held()).toHaveLength(1);
    await db.owner`delete from workspaces where id=${a.workspace.id}`;
    expect(await held()).toHaveLength(0);
  });

  it('explains the format and the check when the address is missing or malformed', async () => {
    const app = server();
    const a = await app.workspace();
    for (const address of [
      undefined,
      'acme',
      `ab@${DOMAIN}`,
      `${'a'.repeat(65)}@${DOMAIN}`,
      `a..b@${DOMAIN}`,
      `-acme@${DOMAIN}`,
      `acme.@${DOMAIN}`,
      `ac_me@${DOMAIN}`,
      'acme-clinic@inbox.example.org',
      `acme@${DOMAIN}@${DOMAIN}`,
    ]) {
      const refused = await a.preview(address);
      expect(refused, String(address)).toMatchObject({
        status: 422,
        body: { error: { code: 'invalid_settings' } },
      });
      expect(refused.body.error.message).toContain('3 to 64 characters');
      expect(refused.body.error.message).toContain(PATH);
    }
  });
});

describe('blocked names', () => {
  const variants = (entry: string) => [
    entry,
    `${entry}2`,
    `${entry[0]}-${entry.slice(1)}`,
    `${entry.slice(0, -1)}.${entry.at(-1)}`,
  ];

  it('covers every entry with its separator and trailing-digit variants', () => {
    expect(BLOCKED_INBOX_NAMES.size).toBe(611);
    const more = ['my-retainer', 'tam.loot-team', 'tamloot1', '12345', '1-2-3', 'no-reply.7'];
    expect(
      [...[...BLOCKED_INBOX_NAMES].flatMap(variants), ...more].filter(
        (name) => !blockedInboxName(name),
      ),
    ).toEqual([]);
  });

  it('refuses every entry in the check and in the claim an install makes', async () => {
    const app = server();
    const a = await app.workspace();
    const allowed = await inWorkspace(app.sql, a.workspace.id, async (tx) => {
      const found: string[] = [];
      for (const [i, entry] of [...BLOCKED_INBOX_NAMES].entries()) {
        const name = variants(entry)[i % 4] ?? entry;
        const { available } = await checkInboxAddress(tx, a.workspace.id, DOMAIN, name);
        const code = await planInboxAddress(
          tx,
          RESEND_INBOX.registration,
          { address: `${name}@${DOMAIN}` },
          undefined,
          DOMAIN,
        ).then(
          () => 'claimed',
          (error: AppError) => error.code,
        );
        if (available || !['address_unavailable', 'invalid_settings'].includes(code))
          found.push(name);
      }
      return found;
    });
    expect(allowed).toEqual([]);
  });

  it('refuses them over the API, and installs nothing', async () => {
    const app = server();
    const a = await app.workspace();
    for (const name of [
      ...['noreply', 'paypal'].flatMap(variants),
      'my-retainer',
      'tam.loot',
      '1-2-3',
    ]) {
      expect((await a.check(name)).body, name).toEqual({
        domain: DOMAIN,
        address: `${name}@${DOMAIN}`,
        available: false,
        reason: 'unavailable',
      });
      expect(await a.preview(`${name}@${DOMAIN}`), name).toMatchObject({
        status: 409,
        body: { error: { code: 'address_unavailable' } },
      });
    }
    expect(await a.install(`billing@${DOMAIN}`, 'a'.repeat(64))).toMatchObject({
      status: 409,
      body: { error: { code: 'address_unavailable' } },
    });
    expect(
      await db.owner`select 1 from extension_installations where workspace_id=${a.workspace.id}`,
    ).toHaveLength(0);
  });

  it('leaves ordinary names free', async () => {
    const app = server();
    const a = await app.workspace();
    for (const name of ['acme', 'salesforge', 'supportive', 'dr.cooperman', 'studio54'])
      expect((await a.check(name)).body).toEqual({
        domain: DOMAIN,
        address: `${name}@${DOMAIN}`,
        available: true,
      });
  });
});

describe('checking a name', () => {
  it('suggests the workspace name when it is free, and nothing when it is not', async () => {
    const app = server();
    const name = unique();
    const a = await app.workspace(name.replace('-', ' '));
    expect((await a.check()).body).toEqual({
      domain: DOMAIN,
      address: `${name}@${DOMAIN}`,
      available: true,
    });
    const suggestionFor = async (renamed: string) => {
      const w = await app.workspace();
      await db.owner`update workspaces set name=${renamed} where id=${w.workspace.id}`;
      return w.check();
    };
    const none = { domain: DOMAIN, address: null, available: false };
    expect((await suggestionFor('מרפאת שיניים')).body).toEqual(none);
    expect((await suggestionFor('Support')).body).toEqual(none);
    expect((await a.check('A..b')).body).toMatchObject({ ...none, reason: 'invalid' });
    expect((await a.check(name.toUpperCase())).body.available).toBe(true);
  });

  it('is for admins, over REST and MCP', async () => {
    const app = server();
    const a = await app.workspace();
    for (const key of [a.keys.editor, a.keys.agent])
      expect((await a.check('acme', key)).status).toBe(403);
    const agent = await app.mcpClient(a.keys.agent);
    expect((await agent.call('check_inbox_address', { name: 'acme' })).isError).toBe(true);
    // An agent can still propose the address for a person to approve.
    const proposed = await agent.call('preview_extension', {
      registrationId: RESEND_INBOX.registration,
      version: '1.0.0',
      settings: { createPeople: 'never', address: `${unique()}@${DOMAIN}` },
    });
    expect(proposed.isError).toBe(false);
    await agent.close();
    const admin = await app.mcpClient(a.keys.admin);
    expect(await admin.call('check_inbox_address', { name: 'billing' })).toMatchObject({
      isError: false,
      body: { address: `billing@${DOMAIN}`, available: false, reason: 'unavailable' },
    });
    await admin.close();
  });

  it('allows each person 30 checks a minute in a workspace, counted together under load', async () => {
    const app = server();
    const a = await app.workspace();
    const caller = (id: string): Caller => ({
      workspaceId: a.workspace.id,
      actor: { type: 'user', id },
      scopes: ['admin'],
    });
    // One window for all of them, whenever the minute turns.
    const once = (id: string) =>
      inWorkspace(app.sql, a.workspace.id, async (tx) => {
        await countInboxAddressCheck(tx, caller(id));
        await tx`update resend_inbox_address_checks
          set window_start=date_trunc('minute',now())+interval '1 hour' where actor_id=${id}`;
      });
    const results = await Promise.allSettled(Array.from({ length: 40 }, () => once('admin')));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(30);
    const refused = await a.check('acme');
    expect(refused).toMatchObject({ status: 429, body: { error: { code: 'rate_limited' } } });
    expect((await a.check('acme', a.keys.other)).status).toBe(200);
  });

  it('fails domain_not_configured without a domain', async () => {
    const app = server(null);
    const a = await app.workspace();
    const code = { status: 409, body: { error: { code: 'domain_not_configured' } } };
    expect(await a.check()).toMatchObject(code);
    expect(await a.preview(`acme@${DOMAIN}`)).toMatchObject(code);
  });
});

it('hides one workspace’s claim from another', async () => {
  const app = server();
  const [a, b] = await Promise.all([app.workspace(), app.workspace()]);
  const address = `${unique()}@${DOMAIN}`;
  const plan = await a.preview(address);
  await a.install(address, plan.body.planDigest);
  const seen = (id: string) =>
    inWorkspace(app.sql, id, (tx) => tx`select name from resend_inbox_addresses`);
  expect(await seen(a.workspace.id)).toHaveLength(1);
  expect(await seen(b.workspace.id)).toHaveLength(0);
  await expect(
    inWorkspace(
      app.sql,
      b.workspace.id,
      (tx) => tx`insert into resend_inbox_addresses (workspace_id,name,domain)
        values (${a.workspace.id},${unique()},${DOMAIN})`,
    ),
  ).rejects.toThrow();
});
