import { randomUUID } from 'node:crypto';
import { RESEND_INBOX } from '@retainer/runner/resend-inbox-contract';
import {
  JOB_CALL_OPERATION,
  JOB_WHATSAPP_OPERATION,
  type JobEffectRequest,
  type JobFence,
} from '@retainer/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extensionMailboxes } from '../../src/agents/mail.js';
import { jobRules } from '../../src/agents/rules.js';
import { jobToolBinding, jobToolGrant, jobToolReady } from '../../src/agents/tool-contracts.js';
import {
  appendJobInbox,
  createJob,
  findJobThreadOwner,
  saveReceipt,
} from '../../src/assignment-runtime/delivery.js';
import { AssignmentEngine } from '../../src/assignment-runtime/engine.js';
import { closeJob, lockJob } from '../../src/assignment-runtime/state.js';
import type { AssignmentLease, JobAuthority } from '../../src/assignment-runtime/types.js';
import type { Caller } from '../../src/caller.js';
import type { CustomerDialer } from '../../src/channel-runtime/provider.js';
import type { WhatsAppProvider } from '../../src/channel-runtime/whatsapp-provider.js';
import { inWorkspace, lockSchemaShared } from '../../src/db/tx.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { Extensions } from '../../src/extensions/service.js';
import { installedTools } from '../../src/extensions/tools.js';
import {
  assignCustomerNumber,
  setCustomerNumberWhatsApp,
} from '../../src/operator/customer-numbers.js';
import { changeWhatsAppTemplate } from '../../src/operator/whatsapp-templates.js';
import { runSchemaChange } from '../../src/schema-engine/engine.js';
import { useTestDatabase } from '../helpers/db.js';
import { DOMAIN, ORIGIN, resendDeployment } from '../helpers/resend-inbox.js';

const db = useTestDatabase();

beforeEach(() => vi.stubEnv('RESEND_INBOX_API_KEY', 'team-key'));
afterEach(() => vi.unstubAllEnvs());

const deployment = (options?: Parameters<typeof resendDeployment>[1]) =>
  resendDeployment(db, options);

describe('Resend Inbox through the real API, queue and RLS Postgres', () => {
  it('keeps two workspaces on one Resend key out of each other’s mail', async () => {
    const { app, resend, workspace } = await deployment();
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`);
    const b = await workspace(`Bravo ${randomUUID().slice(0, 8)}`);
    for (const w of [a, b])
      expect(await w.drain()).toEqual([
        { functionId: RESEND_INBOX.setup, status: 'succeeded', code: null },
      ]);
    const inboxA = await a.kvInbox();
    const inboxB = await b.kvInbox();
    if (!inboxA || !inboxB) throw new Error('missing inboxes');
    expect(inboxA.address).toBe(`${a.workspace.slug}@${DOMAIN}`);
    expect([...resend.inboxes.values()].map((i) => i.name).sort()).toEqual(
      [`retainer:${a.workspace.id}`, `retainer:${b.workspace.id}`].sort(),
    );

    // A known person in A is linked by address.
    const dana = await app.request('/v1/objects/person/records', {
      key: a.keys.admin,
      body: { values: { name: 'Dana', emails: 'dana@example.com' } },
    });
    expect(dana.status).toBe(201);

    // Both inboxes hold mail with the same participants.
    const both = [inboxA.address, inboxB.address];
    const mail = (to: string) => ({
      direction: 'inbound' as const,
      from: 'Dana Levi <dana@example.com>',
      to: [to],
      cc: both.filter((x) => x !== to),
      reply_to: [],
      subject: `Hello ${to}`,
      text: `Secret for ${to}`,
      html: null,
      attachments: [] as [],
    });
    const fromA = resend.deliver(inboxA.id, mail(inboxA.address));
    const fromB = resend.deliver(inboxB.id, mail(inboxB.address));
    for (const w of [a, b])
      expect((await w.poll()).every((r) => r.status === 'succeeded')).toBe(true);

    const [eventA] = await a.events();
    const [eventB] = await b.events();
    expect(await a.events()).toHaveLength(1);
    expect(eventA?.external_id).toBe(`${fromA.thread}:${fromA.email}`);
    expect(eventB?.external_id).toBe(`${fromB.thread}:${fromB.email}`);
    const textA = await a.content(eventA?.event_id ?? '');
    expect(
      textA.startsWith(`Reply reference: ${eventA?.item}\nFrom: Dana Levi <dana@example.com>`),
    ).toBe(true);
    expect(textA).toContain(`Secret for ${inboxA.address}`);
    expect(textA).not.toContain(`Secret for ${inboxB.address}`);
    const record = await app.request(`/v1/records/${eventA?.event_id}`, { key: a.keys.admin });
    expect(JSON.stringify(record.body)).toContain(dana.body.id);

    // An agent may name the email by its event or by the reference its text shows, in its
    // own inbox only.
    const mailbox = extensionMailboxes(
      app.sql,
      { functions: [] } as never,
      {} as never,
    ).resend_inbox;
    const answer = (replyTo = '') =>
      inWorkspace(app.sql, a.workspace.id, async (tx) =>
        mailbox?.resolve(
          tx,
          a.workspace.id,
          {
            provider: 'resend-inbox',
            installationId: a.id,
            registrationId: randomUUID(),
            connectionId: null,
            ownerId: null,
            generation: null,
          },
          { tool: 'email_reply', input: { replyTo, text: 'Hi Dana' } },
        ),
      );
    const named = await answer(eventA?.event_id);
    expect(named).toMatchObject({
      input: { replyReference: eventA?.item },
      recipients: ['dana@example.com'],
    });
    expect(await answer(eventA?.item)).toEqual(named);
    await expect(answer(eventB?.item)).rejects.toMatchObject({ code: 'invalid_input' });

    // B tries A's reference: refused before any Resend request.
    resend.calls.length = 0;
    expect(
      await b.tool(RESEND_INBOX.reply, { replyReference: eventA?.item, body: 'x' }),
    ).toMatchObject({
      status: 'failed',
      code: 'not_in_inbox',
    });
    expect(resend.calls).toEqual([]);
    // Provider IDs alongside a valid reference fail input validation before dispatch.
    await expect(
      b.tool(RESEND_INBOX.reply, {
        replyReference: eventB?.item,
        body: 'x',
        threadId: fromA.thread,
      }),
    ).rejects.toThrow();
    expect(resend.calls).toEqual([]);
    // The same in reverse.
    expect(
      await a.tool(RESEND_INBOX.reply, { replyReference: eventB?.item, body: 'x' }),
    ).toMatchObject({
      status: 'failed',
      code: 'not_in_inbox',
    });
    expect(resend.calls).toEqual([]);

    // B's own reply works and touches only B's inbox.
    const replied = await b.tool(RESEND_INBOX.reply, {
      replyReference: eventB?.item,
      body: 'Hi Dana',
    });
    expect(replied).toMatchObject({
      status: 'succeeded',
      output: { from: inboxB.address, emailId: expect.any(String) },
    });
    expect(resend.calls.map((c) => [c.method, c.path])).toEqual([
      ['POST', `/inboxes/${inboxB.id}/threads/${fromB.thread}/emails/${fromB.email}/reply`],
    ]);
    // The next poll imports it as an outbound event in the same thread.
    await b.poll();
    const afterReply = await b.events();
    expect(afterReply).toHaveLength(2);
    const reply = await b.content(afterReply[1]?.event_id ?? '');
    expect(reply).toContain('Direction: outbound');
    expect(reply).toContain('Reply goes to: Dana Levi <dana@example.com>');
    expect(await a.events()).toHaveLength(1);
    for (const call of resend.calls)
      expect(call.path.startsWith(`/inboxes/${inboxA.id}`)).toBe(false);
  });

  it('sends new mail from a tool, and resumes the same inbox across disable, reinstall and rename', async () => {
    const { app, resend, workspace } = await deployment();
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`);
    await a.drain();
    const inbox = await a.kvInbox();
    if (!inbox) throw new Error('missing inbox');
    expect(await a.tool(RESEND_INBOX.info, {})).toMatchObject({
      status: 'succeeded',
      output: { address: inbox.address },
    });
    const sent = await a.tool(RESEND_INBOX.send, {
      to: 'dana@example.com',
      subject: 'Your quote',
      body: 'Here it is.',
    });
    expect(sent).toMatchObject({ status: 'succeeded', output: { from: inbox.address } });
    await a.poll();
    const [outbound] = await a.events();
    const text = await a.content(outbound?.event_id ?? '');
    expect(text).toContain('Direction: outbound');
    expect(text).toContain('Reply goes to: dana@example.com');
    // A follow-up to an unanswered email: reply on outbound mail.
    expect(
      await a.tool(RESEND_INBOX.reply, { replyReference: outbound?.item, body: 'Any news?' }),
    ).toMatchObject({ status: 'succeeded' });

    // Disable, receive mail, enable: it is imported, and the old reference still works.
    expect(
      (await app.request(`/v1/extensions/${a.id}/disable`, { key: a.keys.admin, body: {} })).status,
    ).toBe(200);
    resend.deliver(inbox.id, {
      direction: 'inbound',
      from: 'eve@example.com',
      to: [inbox.address],
      cc: [],
      reply_to: [],
      subject: 'While you were away',
      text: 'Hello',
      html: null,
      attachments: [],
    });
    expect(
      (await app.request(`/v1/extensions/${a.id}/enable`, { key: a.keys.admin, body: {} })).status,
    ).toBe(200);
    expect((await a.drain()).map((r) => r.status)).toEqual(['succeeded']);
    await a.poll();
    // The sent email, the follow-up and the mail that arrived while disabled.
    expect(await a.events()).toHaveLength(3);
    expect(
      await a.tool(RESEND_INBOX.reply, { replyReference: outbound?.item, body: 'Still there?' }),
    ).toMatchObject({ status: 'succeeded' });

    // Rename the workspace, uninstall and reinstall: same inbox, events kept, mail caught up.
    await db.owner`update workspaces set name='Renamed' where id=${a.workspace.id}`;
    expect(
      (await app.request(`/v1/extensions/${a.id}/uninstall`, { key: a.keys.admin, body: {} }))
        .status,
    ).toBe(200);
    await a.drain();
    expect(
      (await db.owner`select state from extension_installations where id=${a.id}`)[0]?.state,
    ).toBe('uninstalled');
    expect(await a.events()).toHaveLength(3);
    resend.deliver(inbox.id, {
      direction: 'inbound',
      from: 'eve@example.com',
      to: [inbox.address],
      cc: [],
      reply_to: [],
      subject: 'After uninstall',
      text: 'Hello again',
      html: null,
      attachments: [],
    });
    const again = await a.install(inbox.address);
    expect(again.status).toBe(201);
    expect(again.body.id).toBe(a.id);
    resend.calls.length = 0;
    expect((await a.drain()).map((r) => r.status)).toEqual(['succeeded']);
    expect(resend.calls).toMatchObject([{ method: 'GET', path: `/inboxes/${inbox.id}` }]);
    expect(await a.kvInbox()).toEqual(inbox);
    expect(resend.inboxes.size).toBe(1);
    await a.poll();
    expect(await a.events()).toHaveLength(5);
    expect(
      await a.tool(RESEND_INBOX.reply, { replyReference: outbound?.item, body: 'Back again' }),
    ).toMatchObject({ status: 'succeeded' });
  });

  it('converges on one inbox and one binding when two setups overlap', async () => {
    const { resend, setups, workspace } = await deployment({ overlapSetup: true });
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`);
    await a.drain();
    expect(setups).toEqual([{ status: 'succeeded' }, { status: 'succeeded' }]);
    // Both tried to create it; the loser adopted the winner's by name.
    expect(resend.calls.filter((c) => c.method === 'POST' && c.path === '/inboxes')).toHaveLength(
      2,
    );
    const [inbox] = [...resend.inboxes.values()];
    expect(resend.inboxes.size).toBe(1);
    expect(
      await db.owner`select value,revision::int from extension_kv
      where installation_id=${a.id} and key='inbox'`,
    ).toEqual([{ value: { id: inbox?.id, address: inbox?.address }, revision: 1 }]);
    expect(
      await db.owner`select id from source_accounts where workspace_id=${a.workspace.id}`,
    ).toHaveLength(1);
  });

  it('imports mail whose queued import was cancelled by a disable', async () => {
    const { app, resend, workspace } = await deployment();
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`);
    await a.drain();
    const inbox = await a.kvInbox();
    if (!inbox) throw new Error('missing inbox');
    const { thread } = resend.deliver(inbox.id, {
      direction: 'inbound',
      from: 'eve@example.com',
      to: [inbox.address],
      cc: [],
      reply_to: [],
      subject: 'An hour ago',
      text: 'Hello',
      html: null,
      attachments: [],
    });
    // Older than the overlap, so no later scan lists its thread again.
    const email = resend.threads.get(thread)?.emails[0];
    if (email) email.received_at = new Date(Date.now() - 3_600_000).toISOString();
    await a.pollOnly();
    for (const action of ['disable', 'enable'])
      expect(
        (await app.request(`/v1/extensions/${a.id}/${action}`, { key: a.keys.admin, body: {} }))
          .status,
      ).toBe(200);
    expect(
      await db.owner`select status from extension_jobs
        where installation_id=${a.id} and function_id=${RESEND_INBOX.import}`,
    ).toEqual([{ status: 'cancelled' }]);
    await a.drain();
    expect(await a.events()).toHaveLength(0);
    await a.poll();
    await a.poll();
    expect(await a.events()).toHaveLength(1);
  });

  it('delivers once when an answer is lost, and carries the longest body in any script', async () => {
    const { resend, workspace } = await deployment();
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`);
    await a.drain();
    resend.lost.answers = 1;
    const body = '\u6f22'.repeat(18_000);
    expect(
      await a.tool(RESEND_INBOX.send, { to: 'dana@example.com', subject: 'Quote', body }),
    ).toMatchObject({ status: 'succeeded' });
    await a.poll();
    const events = await a.events();
    expect(events).toHaveLength(1);
    resend.lost.answers = 1;
    expect(
      await a.tool(RESEND_INBOX.reply, { replyReference: events[0]?.item, body }),
    ).toMatchObject({ status: 'succeeded' });
    await a.poll();
    expect(await a.events()).toHaveLength(2);
    expect([...resend.threads.values()].flatMap((t) => t.emails)).toHaveLength(2);
  });

  it('fails setup with provider_not_configured and keeps the key out of other bundles', async () => {
    vi.stubEnv('RESEND_INBOX_API_KEY', '');
    const { resend, workspace } = await deployment();
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`);
    expect(await a.drain()).toEqual([
      { functionId: RESEND_INBOX.setup, status: 'failed', code: 'provider_not_configured' },
    ]);
    expect(resend.calls).toEqual([]);
    expect(
      (await db.owner`select last_error from extension_installations where id=${a.id}`)[0]
        ?.last_error,
    ).toBe('provider_not_configured');
  });
});

describe('The address an admin chooses (spec §11)', () => {
  const claims = () =>
    db.owner<{ workspace_id: string; name: string }[]>`
      select workspace_id,name from resend_inbox_addresses`;
  const nameOf = (address: string) => address.split('@')[0];

  it('creates the inbox at the chosen address and shows it everywhere', async () => {
    const { app, resend, workspace } = await deployment();
    const name = `clinic.${randomUUID().slice(0, 8)}`;
    // Input is lowercased.
    const a = await workspace(
      `Acme ${randomUUID().slice(0, 8)}`,
      `${name.toUpperCase()}@${DOMAIN}`,
    );
    await a.drain();
    const address = `${name}@${DOMAIN}`;
    expect([...resend.inboxes.values()].map((i) => i.address)).toEqual([address]);
    expect((await a.kvInbox())?.address).toBe(address);
    expect(await a.detail()).toMatchObject({ state: 'active', settings: { address } });
    const mcp = await app.mcpClient(a.keys.admin);
    const read = await mcp.call('get_extension', { id: a.id });
    expect(read.body.settings.address).toBe(address);
    await mcp.close();
    expect(await a.tool(RESEND_INBOX.info, {})).toMatchObject({ output: { address } });
  });

  it('asks for another name when Resend has the first, and frees the first', async () => {
    const { app, resend, workspace } = await deployment();
    const taken = `taken-${randomUUID().slice(0, 8)}@${DOMAIN}`;
    resend.inboxes.set('x', { id: randomUUID(), name: 'someone else', address: taken });
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`, taken);
    expect(await a.drain()).toMatchObject([{ status: 'failed', code: 'address_taken' }]);
    expect(await a.detail()).toMatchObject({ state: 'setup_failed', lastError: 'address_taken' });
    // Its own refused name is not offered back.
    const check = await app.request(`/v1/extensions/resend-inbox/address?name=${nameOf(taken)}`, {
      key: a.keys.admin,
    });
    expect(check.body).toMatchObject({ available: false, reason: 'unavailable' });

    // A blocked name is refused and leaves the claim alone.
    expect(await a.rename(`billing@${DOMAIN}`)).toMatchObject({
      status: 409,
      body: { error: { code: 'address_unavailable' } },
    });
    expect((await claims()).map((c) => c.name)).toContain(nameOf(taken));

    const second = `second-${randomUUID().slice(0, 8)}@${DOMAIN}`;
    const renamed = await a.rename(second);
    expect(renamed).toMatchObject({ status: 200, body: { state: 'installing', lastError: null } });
    expect(await a.drain()).toMatchObject([{ status: 'succeeded' }]);
    expect(await a.detail()).toMatchObject({ state: 'active', settings: { address: second } });
    expect((await a.kvInbox())?.address).toBe(second);
    const names = (await claims()).map((c) => c.name);
    expect(names).toContain(nameOf(second));
    expect(names).not.toContain(nameOf(taken));
    // Once it has an inbox, the exception is over.
    expect(await a.rename(taken)).toMatchObject({
      status: 409,
      body: { error: { code: 'address_permanent' } },
    });
  });

  it('drops the claim when uninstalled after Resend refused the address', async () => {
    const { resend, workspace } = await deployment();
    const taken = `taken-${randomUUID().slice(0, 8)}@${DOMAIN}`;
    resend.inboxes.set('x', { id: randomUUID(), name: 'someone else', address: taken });
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`, taken);
    await a.drain();
    expect((await a.change('uninstall')).status).toBe(200);
    await a.drain();
    expect((await claims()).map((c) => c.name)).not.toContain(nameOf(taken));
    expect((await a.detail()).settings).not.toHaveProperty('address');
    const other = `other-${randomUUID().slice(0, 8)}@${DOMAIN}`;
    expect((await a.install(other)).status).toBe(201);
    expect(await a.drain()).toMatchObject([{ status: 'succeeded' }]);
    expect((await a.kvInbox())?.address).toBe(other);
  });

  it('still lets the admin choose another name, or start over, after disabling a refused setup', async () => {
    const { resend, workspace } = await deployment();
    const refused = async () => {
      const taken = `taken-${randomUUID().slice(0, 8)}@${DOMAIN}`;
      resend.inboxes.set(taken, { id: randomUUID(), name: 'someone else', address: taken });
      const w = await workspace(`Acme ${randomUUID().slice(0, 8)}`, taken);
      await w.drain();
      expect((await w.change('disable')).status).toBe(200);
      expect(await w.detail()).toMatchObject({ state: 'disabled', lastError: 'address_taken' });
      return w;
    };
    const next = () => `other-${randomUUID().slice(0, 8)}@${DOMAIN}`;
    const a = await refused();
    const first = next();
    expect((await a.rename(first)).status).toBe(200);
    expect(await a.drain()).toMatchObject([{ status: 'succeeded' }]);
    expect((await a.kvInbox())?.address).toBe(first);

    const b = await refused();
    expect((await b.change('uninstall')).status).toBe(200);
    await b.drain();
    const second = next();
    expect((await b.install(second)).status).toBe(201);
    expect(await b.drain()).toMatchObject([{ status: 'succeeded' }]);
    expect((await b.kvInbox())?.address).toBe(second);
  });

  it('keeps the name after any other setup failure', async () => {
    vi.stubEnv('RESEND_INBOX_API_KEY', '');
    const { workspace } = await deployment();
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`);
    await a.drain();
    expect(await a.detail()).toMatchObject({ lastError: 'provider_not_configured' });
    expect(await a.rename(`other-${randomUUID().slice(0, 8)}@${DOMAIN}`)).toMatchObject({
      status: 409,
      body: { error: { code: 'address_permanent' } },
    });
  });

  it('keeps the address and its inbox through an upgrade, and refuses another in one', async () => {
    const { app, catalog, resend, workspace } = await deployment({ newer: '1.1.0' });
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`);
    await a.drain();
    const inbox = await a.kvInbox();
    if (!inbox) throw new Error('missing inbox');
    const all = catalog.list().map((release) => release.digest);
    // Without a domain, as in a worker: an unchanged address needs none.
    const extensions = new Extensions(app.sql, catalog, undefined, new Set(all));
    expect(await extensions.autoUpgrade(a.workspace.id, a.id)).toBe('upgraded');
    expect(await a.drain()).toMatchObject([{ status: 'succeeded' }]);
    expect(await a.detail()).toMatchObject({
      version: '1.1.0',
      state: 'active',
      settings: { address: inbox.address },
    });

    const back = (settings: object) =>
      app.request(`/v1/extensions/${a.id}/upgrade`, {
        key: a.keys.admin,
        body: {
          releaseDigest: catalog.get(RESEND_INBOX.registration, '1.0.0').digest,
          rollback: true,
          settings,
        },
      });
    expect(await back({ address: `other-${randomUUID().slice(0, 8)}@${DOMAIN}` })).toMatchObject({
      status: 409,
      body: { error: { code: 'address_permanent' } },
    });
    expect((await back({})).status).toBe(200);
    await a.drain();
    expect((await a.detail()).settings.address).toBe(inbox.address);
    expect(await a.kvInbox()).toEqual(inbox);
    expect(resend.inboxes.size).toBe(1);
  });

  it('gives a disabled installation without a claim a new inbox once its old one is deleted', async () => {
    const { app, catalog, resend, workspace } = await deployment({ newer: '1.1.0' });
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`);
    await a.drain();
    const old = await a.kvInbox();
    if (!old) throw new Error('missing inbox');
    const receive = (inbox: string) =>
      resend.deliver(inbox, {
        direction: 'inbound',
        from: 'eve@example.com',
        to: [],
        cc: [],
        reply_to: [],
        subject: 'Hello',
        text: 'Hello',
        html: null,
        attachments: [],
      });
    receive(old.id);
    await a.poll();
    // As installed before addresses were chosen.
    await db.owner`delete from resend_inbox_addresses where workspace_id=${a.workspace.id}`;
    await db.owner`update extension_installations set settings=settings-'address' where id=${a.id}`;
    const all = catalog.list().map((release) => release.digest);
    await new Extensions(app.sql, catalog, undefined, new Set(all)).autoUpgrade(
      a.workspace.id,
      a.id,
    );
    expect((await a.change('disable')).status).toBe(200);
    const address = `chosen-${randomUUID().slice(0, 8)}@${DOMAIN}`;
    const { availableUpgrade } = await a.detail();
    expect(availableUpgrade).toMatchObject({ inputKeys: ['address'] });
    resend.inboxes.delete(old.id);
    const upgraded = await app.request(`/v1/extensions/${a.id}/upgrade`, {
      key: a.keys.admin,
      body: { releaseDigest: availableUpgrade.digest, settings: { address } },
    });
    expect(upgraded.status).toBe(200);
    expect(await a.drain()).toMatchObject([{ status: 'succeeded' }]);
    expect(await a.detail()).toMatchObject({
      version: '1.1.0',
      state: 'active',
      settings: { address },
    });
    const [inbox] = [...resend.inboxes.values()];
    expect(resend.inboxes.size).toBe(1);
    expect(await a.kvInbox()).toEqual({ id: inbox?.id, address, account: old.id });
    receive(inbox?.id ?? '');
    await a.poll();
    // Mail from before stays, and new mail joins it.
    expect(await a.events()).toHaveLength(2);
    expect(
      await a.tool(RESEND_INBOX.send, { to: 'eve@example.com', subject: 'Hi', body: 'Hi' }),
    ).toMatchObject({ status: 'succeeded', output: { from: address } });
  });

  it('refuses another address on every path, and keeps the first with its inbox', async () => {
    const { app, resend, workspace } = await deployment();
    const a = await workspace(`Acme ${randomUUID().slice(0, 8)}`);
    await a.drain();
    const inbox = await a.kvInbox();
    if (!inbox) throw new Error('missing inbox');
    const other = `other-${randomUUID().slice(0, 8)}@${DOMAIN}`;
    const permanent = { status: 409, body: { error: { code: 'address_permanent' } } };
    expect(await a.rename(other)).toMatchObject(permanent);
    const reconnect = {
      registrationId: RESEND_INBOX.registration,
      version: '1.0.0',
      settings: { createPeople: 'never', address: other },
      reconnect: true,
      installationId: a.id,
    };
    expect(
      await app.request('/v1/extensions/preview', { key: a.keys.admin, body: reconnect }),
    ).toMatchObject(permanent);
    // A preview of the address it has does not let another one through.
    const reviewed = await app.request('/v1/extensions/preview', {
      key: a.keys.admin,
      body: { ...reconnect, settings: { createPeople: 'never', address: inbox.address } },
    });
    expect(reviewed.status).toBe(200);
    expect(
      await app.request(`/v1/extensions/${a.id}/reconnect`, {
        key: a.keys.admin,
        body: { ...reconnect, planDigest: reviewed.body.planDigest },
        headers: { 'Idempotency-Key': randomUUID() },
      }),
    ).toMatchObject(permanent);

    expect((await a.change('disable')).status).toBe(200);
    expect(await a.rename(other)).toMatchObject(permanent);
    expect((await a.change('enable')).status).toBe(200);
    await a.drain();
    expect((await a.change('uninstall')).status).toBe(200);
    await a.drain();
    expect(await a.install(other)).toMatchObject(permanent);
    // The check offers the workspace its own address.
    const suggested = await app.request('/v1/extensions/resend-inbox/address', {
      key: a.keys.admin,
    });
    expect(suggested.body).toEqual({ domain: DOMAIN, address: inbox.address, available: true });
    expect((await a.install(inbox.address)).status).toBe(201);
    await a.drain();
    expect(await a.kvInbox()).toEqual(inbox);
    expect(resend.inboxes.size).toBe(1);
  });
});
