import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { agentAccessOf, agentCaller } from '../../src/agent-runtime/access.js';
import { type Caller, oauthActorId } from '../../src/caller.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { inWorkspace } from '../../src/db/tx.js';
import type { AppError } from '../../src/errors.js';
import { actForPerson, requirePerson, trustConnection } from '../../src/trust.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../../src/workspaces/organizations.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { type AccountsTestApp, startAccountsApp } from '../helpers/accounts.js';
import { useTestDatabase } from '../helpers/db.js';
import {
  authorize,
  CLAUDE_CLIENT_ID,
  connect,
  consent,
  fetchClientMetadata,
} from '../helpers/oauth.js';

// "Can act for me" (docs/specs/agent-trust.md 5, 11): who can be trusted, how a
// person turns it on and off, and that turning it off cannot race a decision.

const db = useTestDatabase();
let app: AccountsTestApp;
let runtime: ReturnType<typeof db.connect>;

beforeAll(() => {
  app = startAccountsApp(db, { fetchClientMetadata });
  runtime = db.connect({ role: RUNTIME_ROLE, max: 4 });
});

async function setup(role: 'admin' | 'editor' | 'viewer' = 'editor') {
  const organization = (await createOrganization(db.owner, { name: 'Trust Co' })).id;
  const workspace = await createWorkspace(db.owner, {
    name: 'Trust',
    slug: `trust-${randomUUID().slice(0, 8)}`,
    template: 'sales',
    organization,
  });
  const join = async (name: string, as: 'admin' | 'editor' | 'viewer') => {
    const email = `${randomUUID().slice(0, 8)}@trust.test`;
    const signed = await app.signIn({ email, name });
    await setOrganizationMember(db.owner, { organization, email, role: 'member' });
    await setWorkspaceMember(db.owner, { workspace: workspace.id, email, role: as });
    return { ...signed, email };
  };
  return { workspace, organization, ariel: await join('Ariel', role), join };
}
type Setup = Awaited<ReturnType<typeof setup>>;

const appCaller = (t: Setup): Caller => ({
  workspaceId: t.workspace.id,
  actor: { type: 'agent', id: oauthActorId(CLAUDE_CLIENT_ID, t.ariel.userId), name: 'Claude' },
  scopes: ['read', 'write'],
  connectedBy: t.ariel.userId,
  person: {
    id: t.ariel.userId,
    name: 'Ariel',
    check: {
      kind: 'oauth',
      subject: t.ariel.userId,
      workspace: t.workspace.id,
      client: CLAUDE_CLIENT_ID,
    },
  },
});
const act = (caller: Caller, role?: 'admin' | 'editor') =>
  inWorkspace(runtime, caller.workspaceId, (tx) => actForPerson(tx, caller, role));

const connections = async (cookie: string) => {
  const res = await app.account('/account/connections', { cookie });
  return ((await res.json()) as { connections: { id: string; trusted?: boolean }[] }).connections;
};
const setTrust = (cookie: string, id: string, on: boolean) =>
  app.account(`/account/connections/${id}/trust`, { cookie, method: 'PUT', body: { on } });
const errorCode = async (res: Response) =>
  ((await res.json()) as { error: { code: string } }).error.code;

describe('turning it on', () => {
  it('trusts the app the person connected with the switch on, as them through the app', async () => {
    const t = await setup();
    await connect(app.accounts, {
      cookie: t.ariel.cookie,
      workspaceId: t.workspace.id,
      trust: true,
    });
    expect(await act(appCaller(t))).toMatchObject({
      actor: { type: 'user', id: t.ariel.userId, name: 'Ariel', via: 'Claude' },
      userId: t.ariel.userId,
      scopes: ['read', 'write'],
      trusted: true,
    });
    // An editor's agent does not reach an admin's decisions.
    expect(await act(appCaller(t), 'admin')).toBeUndefined();
    expect((await connections(t.ariel.cookie)).map((c) => c.trusted)).toEqual([true]);
    const mail = await db.owner`select subject from cli_mail where recipient=${t.ariel.email}`;
    expect(mail).toEqual([{ subject: 'Claude can now act for you in Retainer' }]);
  });

  it('leaves an app untrusted when connected without it, and connecting again without it turns it off', async () => {
    const t = await setup();
    const input = { cookie: t.ariel.cookie, workspaceId: t.workspace.id };
    await connect(app.accounts, input);
    expect(await act(appCaller(t))).toBeUndefined();
    await connect(app.accounts, { ...input, trust: true });
    expect(await act(appCaller(t))).toBeDefined();
    await connect(app.accounts, input);
    expect(await act(appCaller(t))).toBeUndefined();
  });

  it('needs a recent sign-in, and a passkey once the person has one', async () => {
    const t = await setup();
    await connect(app.accounts, { cookie: t.ariel.cookie, workspaceId: t.workspace.id });
    const [connection] = await connections(t.ariel.cookie);
    const id = connection?.id as string;
    await db.owner`update sessions set created_at=now()-interval '13 hours' where user_id=${t.ariel.userId}`;
    expect(await errorCode(await setTrust(t.ariel.cookie, id, true))).toBe('sign_in_required');
    const flow = await authorize(app.accounts, { cookie: t.ariel.cookie });
    const refused = await consent(app.accounts, flow, {
      cookie: t.ariel.cookie,
      workspaceId: t.workspace.id,
      trust: true,
    });
    expect(await errorCode(refused)).toBe('sign_in_required');
    await db.owner`update sessions set created_at=now() where user_id=${t.ariel.userId}`;
    await db.owner`insert into passkeys (id, user_id, credential_id, public_key, counter, device_type, backed_up)
      values (${randomUUID()}, ${t.ariel.userId}, ${randomUUID()}, 'key', 0, 'singleDevice', false)`;
    expect(await errorCode(await setTrust(t.ariel.cookie, id, true))).toBe('passkey_required');
    expect(await act(appCaller(t))).toBeUndefined();
    // Turning it off never asks.
    expect((await setTrust(t.ariel.cookie, id, false)).status).toBe(204);
  });

  it('is refused to a viewer, and ends with the role', async () => {
    const t = await setup('viewer');
    const flow = await authorize(app.accounts, { cookie: t.ariel.cookie });
    const input = { cookie: t.ariel.cookie, workspaceId: t.workspace.id, trust: true };
    expect((await consent(app.accounts, flow, input)).status).toBe(403);
    const editor = await setup();
    await connect(app.accounts, {
      cookie: editor.ariel.cookie,
      workspaceId: editor.workspace.id,
      trust: true,
    });
    await setWorkspaceMember(db.owner, {
      workspace: editor.workspace.id,
      email: editor.ariel.email,
      role: 'viewer',
    });
    expect(await act(appCaller(editor))).toBeUndefined();
  });
});

describe('turning it off', () => {
  it('lets an admin turn a member’s app off, and never on', async () => {
    const t = await setup();
    const admin = await t.join('Admin', 'admin');
    await connect(app.accounts, {
      cookie: t.ariel.cookie,
      workspaceId: t.workspace.id,
      trust: true,
    });
    const id = (await connections(t.ariel.cookie))[0]?.id as string;
    expect((await setTrust(admin.cookie, id, false)).status).toBe(204);
    expect(await act(appCaller(t))).toBeUndefined();
    expect((await setTrust(admin.cookie, id, true)).status).toBe(403);
    expect((await setTrust(t.ariel.cookie, id, true)).status).toBe(204);
    expect(await act(appCaller(t))).toBeDefined();
  });

  it('waits for a decision in flight, then refuses the next one', async () => {
    const t = await setup();
    await connect(app.accounts, {
      cookie: t.ariel.cookie,
      workspaceId: t.workspace.id,
      trust: true,
    });
    const id = (await connections(t.ariel.cookie))[0]?.id as string;
    const order: string[] = [];
    let off: Promise<unknown> | undefined;
    await inWorkspace(runtime, t.workspace.id, async (tx) => {
      expect(await actForPerson(tx, appCaller(t))).toBeDefined();
      off = setTrust(t.ariel.cookie, id, false).then(() => order.push('off'));
      await new Promise((resolve) => setTimeout(resolve, 300));
      order.push('decided');
    });
    await off;
    expect(order).toEqual(['decided', 'off']);
    expect(await act(appCaller(t))).toBeUndefined();
  });

  it('ends with the connection', async () => {
    const t = await setup();
    await connect(app.accounts, {
      cookie: t.ariel.cookie,
      workspaceId: t.workspace.id,
      trust: true,
    });
    const id = (await connections(t.ariel.cookie))[0]?.id as string;
    const res = await app.account(`/account/connections/${id}`, {
      cookie: t.ariel.cookie,
      method: 'DELETE',
    });
    expect(res.status).toBe(204);
    expect(await db.owner`select 1 from agent_trust where user_id=${t.ariel.userId}`).toHaveLength(
      0,
    );
  });
});

describe('who can be trusted', () => {
  const binding = { sessionId: randomUUID(), turnId: randomUUID(), generation: 1 };

  it('trusts a CLI login by its own switch', async () => {
    const t = await setup();
    const loginId = randomUUID();
    await db.owner`insert into cli_logins (id, user_id, machine_name) values (${loginId}, ${t.ariel.userId}, 'laptop')`;
    await db.owner`insert into oauth_clients (client_id, name, redirect_uris, created_at, updated_at)
      values ('retainer-cli', 'Retainer CLI', array['http://127.0.0.1/callback'], now(), now()) on conflict do nothing`;
    const cli = { loginId, userId: t.ariel.userId };
    const caller: Caller = {
      workspaceId: t.workspace.id,
      actor: { type: 'agent', id: `cli:${loginId}` },
      scopes: ['read'],
      connectedBy: t.ariel.userId,
      cli: { ...cli, role: 'editor', userName: 'Ariel' },
      person: { id: t.ariel.userId, name: 'Ariel', check: { kind: 'cli', ...cli } },
    };
    expect(await act(caller)).toBeUndefined();
    expect((await setTrust(t.ariel.cookie, loginId, true)).status).toBe(204);
    expect((await act(caller))?.actor).toMatchObject({ type: 'user', via: 'Retainer CLI' });
    // A chat the CLI starts follows the same switch.
    const chat = await inWorkspace(runtime, t.workspace.id, (tx) =>
      agentCaller(tx, t.workspace.id, { kind: 'cli', ...cli }, binding),
    );
    expect(await act(chat)).toBeDefined();
    expect((await setTrust(t.ariel.cookie, loginId, false)).status).toBe(204);
    expect(await act(chat)).toBeUndefined();
  });

  it('trusts a web chat, and WhatsApp only by its switch', async () => {
    const t = await setup();
    const { userId } = t.ariel;
    const caller = (access: Parameters<typeof agentCaller>[2]) =>
      inWorkspace(runtime, t.workspace.id, (tx) =>
        agentCaller(tx, t.workspace.id, access, binding),
      );
    expect(await act(await caller({ kind: 'member', userId }))).toMatchObject({
      actor: { type: 'user', id: userId, via: 'Retainer agent' },
    });
    const linkId = randomUUID();
    await db.owner`insert into agent_whatsapp_links (id, workspace_id, user_id, phone, activated_at, last_used_at)
      values (${linkId}, ${t.workspace.id}, ${userId}, '15550001111', now(), now())`;
    const whatsapp = await caller({ kind: 'whatsapp', userId, linkId, generation: 1 });
    expect(await act(whatsapp)).toBeUndefined();
    const on = await app.account(`/account/workspaces/${t.workspace.id}/whatsapp/trust`, {
      cookie: t.ariel.cookie,
      method: 'PUT',
      body: { on: true },
    });
    expect(on.status).toBe(204);
    expect((await act(whatsapp))?.actor.via).toBe('Retainer agent on WhatsApp');
  });

  it('never trusts a job, a task, an extension, a key or a recorder, even with the person attached', async () => {
    const t = await setup();
    await connect(app.accounts, {
      cookie: t.ariel.cookie,
      workspaceId: t.workspace.id,
      trust: true,
    });
    const base = appCaller(t);
    const never: Partial<Caller>[] = [
      { run: {} as NonNullable<Caller['run']> },
      { installation: {} as NonNullable<Caller['installation']> },
      { apiKey: { hash: 'a'.repeat(64) } },
      { recorder: { loginId: randomUUID(), userId: t.ariel.userId, schedule: false } },
      { agent: { ...binding, task: { kind: 'job' } as never } },
      { person: { id: t.ariel.userId, name: 'Ariel', check: { kind: 'key', hash: 'x' } } },
      // A worker's reference to a person is not a chat they are typing in.
      {
        person: {
          id: t.ariel.userId,
          name: 'Ariel',
          check: { kind: 'agent', userId: t.ariel.userId },
        },
      },
    ];
    for (const extra of never) {
      const caller = { ...base, ...extra };
      expect(trustConnection(caller)).toBeUndefined();
      expect(await act(caller)).toBeUndefined();
      // Nor can it open a web chat, which would have trust of its own.
      expect(agentAccessOf(caller, { keys: false })).toBeUndefined();
    }
  });

  it('refuses the fixed list to a trusted agent, naming the reason and who decides', async () => {
    const t = await setup();
    await connect(app.accounts, {
      cookie: t.ariel.cookie,
      workspaceId: t.workspace.id,
      trust: true,
    });
    const trusted = (await act(appCaller(t))) as Caller;
    for (const caller of [appCaller(t), trusted]) {
      let error: AppError | undefined;
      try {
        requirePerson(caller, 'permanent_deletion', { url: 'https://retainer.example/x' });
      } catch (thrown) {
        error = thrown as AppError;
      }
      expect(error).toMatchObject({
        status: 403,
        code: 'person_required',
        details: {
          reason: 'permanent_deletion',
          decides: 'your person',
          url: 'https://retainer.example/x',
        },
      });
    }
  });
});
