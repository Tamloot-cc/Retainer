import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createAgentApp } from '@retainer/agent/runtime';
import { executeResendInbox } from '@retainer/runner/resend-inbox';
import { RESEND_INBOX, resendInboxManifest } from '@retainer/runner/resend-inbox-contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extensionMailboxes } from '../../src/agents/mail.js';
import { AgentRuntime } from '../../src/agents/runtime.js';
import { Agents } from '../../src/agents/service.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { discoverJobWorkspaces, JobEngine } from '../../src/job-runtime/engine.js';
import { jobRules } from '../../src/jobs/rules.js';
import { AgentWorker, HttpAgentRunDriver } from '../../src/worker/agents.js';
import { ExecutionRegistry, ExtensionExecutor } from '../../src/worker/extensions.js';
import { ORIGIN, startAccountsApp } from '../helpers/accounts.js';
import { ROLE_SECRET } from '../helpers/agent-role.js';
import { required } from '../helpers/agents.js';
import { callTool } from '../helpers/app.js';
import { createTestDatabase, type TestDatabase } from '../helpers/db.js';
import { addMember, workspaceWithMembers } from '../helpers/members.js';
import { testRunTokens } from '../helpers/model.js';
import { connect, fetchClientMetadata } from '../helpers/oauth.js';

/**
 * One assignment on a real mailbox (agents-rebuild-step-1 §12). Nothing is
 * faked: an MCP client builds the agent, the worker and the extension queue
 * run, Anthropic answers, and Resend carries the mail. The person who replies
 * is another address on the mailbox's own domain, so no mail leaves it.
 *
 * It works from an inbox that exists, and creates and deletes nothing at
 * Resend. A deployment that uses the same inbox imports the messages too. Off
 * unless RETAINER_AGENTS_LIVE_INBOX names the inbox's address. Needs
 * ANTHROPIC_API_KEY and RESEND_INBOX_API_KEY:
 *   RETAINER_AGENTS_LIVE_INBOX=clinic@inbox.example.com pnpm --filter @retainer/server \
 *     exec vitest run --project integration test/db/agents-mailbox-live.test.ts
 * Writes what happened to RETAINER_AGENTS_LIVE_OUT when that is set.
 */
const address = process.env.RETAINER_AGENTS_LIVE_INBOX ?? '';
const RESEND = 'https://api.resend.com';

type Sent = { method: string; path: string; key: string | null; body: string | undefined };

/** Resend's API as the operator, outside Retainer. */
async function resend<T>(
  path: string,
  init: { method?: string; key?: string; body?: string } = {},
) {
  const response = await fetch(`${RESEND}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      authorization: `Bearer ${process.env.RESEND_INBOX_API_KEY}`,
      'user-agent': 'retainer-resend-inbox/1',
      ...(init.body !== undefined && { 'content-type': 'application/json' }),
      ...(init.key && { 'idempotency-key': init.key }),
    },
    ...(init.body !== undefined && { body: init.body }),
  });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : null) as T };
}
type Received = {
  id: string;
  from: string;
  to: string[];
  subject: string;
  text: string | null;
  message_id: string;
};

/** The emails that reached an address, oldest first. */
async function receivedAt(to: string) {
  const { body } = await resend<{ data: Received[] }>('/emails/receiving?limit=50');
  const mine = body.data.filter((email) => email.to.some((one) => one.includes(to))).reverse();
  return Promise.all(
    mine.map(async ({ id }) => (await resend<Received>(`/emails/receiving/${id}`)).body),
  );
}

async function until<T>(what: string, read: () => Promise<T | undefined>, minutes = 5) {
  for (const end = Date.now() + minutes * 60_000; Date.now() < end; await delay(2000)) {
    const value = await read();
    if (value !== undefined) return value;
  }
  throw new Error(`gave up waiting for ${what}`);
}

describe.skipIf(!address)('one assignment on a real mailbox', () => {
  let db: TestDatabase;
  const stop = new AbortController();
  const running: Promise<unknown>[] = [];
  let executor: ExtensionExecutor | undefined;
  beforeAll(async () => {
    delete process.env.ANTHROPIC_BASE_URL;
    db = await createTestDatabase();
  });
  afterAll(async () => {
    stop.abort();
    executor?.stop();
    await Promise.allSettled(running);
    await db?.drop();
  });

  it('sends an email, reads the reply, answers it and finishes', async () => {
    const report: Record<string, unknown> = {};
    const domain = required(address.split('@')[1]);
    const run = randomUUID().slice(0, 8);
    const danaAddress = `agents-live-${run}-dana@${domain}`;
    const inbox = await resend<{ id: string }>(`/inboxes/${address}`);
    expect(inbox.status, JSON.stringify(inbox.body)).toBe(200);

    // The server as it is deployed, with the Resend Inbox extension in its catalog.
    const manifest = resendInboxManifest({
      packageDigest: 'a'.repeat(64),
      handlerDigest: 'b'.repeat(64),
      runtimeContract: 1,
    });
    const catalog = new ExtensionCatalog([
      { manifest, actorCeiling: 'integration', runtimeEnabled: true },
    ]);
    const { digest } = catalog.get(manifest.universalId, manifest.version);
    const activation = new Set([digest]);
    const { tokens } = await testRunTokens();
    const { workspaceId } = await workspaceWithMembers(db.owner, { name: 'Clinic' });
    const ada = await addMember(db.owner, workspaceId, 'Ada Admin', 'admin');
    const sql = db.connect({ role: RUNTIME_ROLE });
    const errors: unknown[] = [];
    const requests: (Sent & { status: number; id?: string })[] = [];
    const inApp = (input: string | URL | Request, init?: RequestInit) =>
      Promise.resolve(app.api.request(String(input), init));
    executor = new ExtensionExecutor({
      sql,
      discoverySql: db.owner,
      catalog,
      tokens,
      activation,
      apiOrigin: ORIGIN,
      owner: 'agents-mailbox-live',
      registry: new ExecutionRegistry(
        manifest.functions.map((fn) => ({
          registrationId: manifest.universalId,
          releaseDigest: digest,
          functionId: fn.universalId,
          handlerDigest: fn.handlerDigest,
          packageDigest: manifest.packageDigest,
          runtimeVersion: 'node24' as const,
          driverTarget: 'resend-inbox',
        })),
      ),
      driver: {
        invoke: (_executable, invocation, signal) =>
          executeResendInbox(invocation, signal, async (input, init) => {
            const url = new URL(String(input));
            if (url.origin === ORIGIN) return inApp(url, init);
            const response = await fetch(url, init);
            if (init?.method === 'POST') {
              const { id } = (await response
                .clone()
                .json()
                .catch(() => ({}))) as { id?: string };
              requests.push({
                method: 'POST',
                path: url.pathname,
                key: new Headers(init.headers).get('idempotency-key'),
                body: init.body as string | undefined,
                status: response.status,
                ...(id && { id }),
              });
            }
            return response;
          }),
      },
    });
    const engine = new JobEngine(sql, 'agents-test-ending-secret-0123456789', { rules: jobRules });
    const mailboxes = extensionMailboxes(sql, catalog.runtime, executor.queue);
    const app = startAccountsApp(db, {
      fetchClientMetadata,
      extensionCatalog: catalog,
      extensionActivation: activation,
      runTokens: tokens,
      inboxDomain: domain,
      agents: {
        service: new Agents(sql, mailboxes),
        runtime: (host) => new AgentRuntime({ sql, engine, mailboxes, host }),
      },
    });
    const role = createAgentApp({
      apiOrigin: ORIGIN,
      runtimeSecret: ROLE_SECRET,
      mastraUrl: 'postgres://unused',
      fetch: inApp as typeof fetch,
    });
    const worker = new AgentWorker({
      discover: (limit, after) => discoverJobWorkspaces(db.owner, limit, after),
      engine,
      tokens,
      driver: new HttpAgentRunDriver('http://agent.test', ROLE_SECRET, ((
        input: string | URL | Request,
        init?: RequestInit,
      ) => Promise.resolve(role.request(new URL(String(input)).pathname, init))) as typeof fetch),
      onError: (error) => errors.push(error),
    });
    // Ada connects an MCP app that may act for her. It installs the mailbox and builds the agent.
    const { cookie } = await app.signIn({ sub: randomUUID(), email: ada.email, name: ada.name });
    const settings = { createPeople: 'never', address };
    const release = { registrationId: manifest.universalId, version: manifest.version, settings };
    const preview = await app.v1('/v1/extensions/preview', {
      cookie,
      workspace: workspaceId,
      method: 'POST',
      body: release,
    });
    const { planDigest } = (await preview.json()) as { planDigest: string };
    const installed = await app.v1('/v1/extensions', {
      cookie,
      workspace: workspaceId,
      method: 'POST',
      idempotencyKey: randomUUID(),
      body: { ...release, planDigest },
    });
    expect(installed.status, await installed.clone().text()).toBe(201);
    const accountId = ((await installed.json()) as { id: string }).id;
    // The inbox exists, so setup finds it stored and takes its path for a reinstalled mailbox.
    await db.owner`insert into extension_kv(workspace_id,installation_id,key,value)
      values(${workspaceId},${accountId},'inbox',${db.owner.json({ id: inbox.body.id, address })})`;
    running.push(
      executor.run({ onError: (error) => errors.push(error) }),
      worker.run({ signal: stop.signal }),
    );
    const { access_token: token } = await connect(app.accounts, {
      cookie,
      workspaceId,
      scope: 'read write',
      trust: true,
    });
    const client = new Client({ name: 'agents-live', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
        fetch: (url, init) => inApp(url, init),
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    const use = async (name: string, args: Record<string, unknown> = {}) => {
      const answer = await callTool(client, name, args);
      expect(answer.isError, `${name}: ${JSON.stringify(answer.body)}`).toBe(false);
      return answer.body;
    };

    // As the guide says: the mailbox's ID comes from list_extensions.
    expect(JSON.stringify(await use('list_extensions'))).toContain(accountId);
    await until('the mailbox to be ready', async () => {
      const [job] =
        await db.owner`select status from extension_jobs where installation_id=${accountId}
        and function_id=${RESEND_INBOX.setup} and status='succeeded'`;
      return job;
    });
    const agent = await use('create_agent', {
      name: 'Visit follow-up',
      definition: {
        instructions: [
          'You follow up with patients of the clinic after a visit.',
          'Email the patient to ask how the visit went, and wait for the reply.',
          'When they answer, thank them in one short reply in the same thread, and finish with what they said.',
        ].join('\n'),
        tools: ['get_context', 'email_send', 'email_reply'],
        channels: { email: { provider: 'resend_inbox', accountId } },
        limits: { days: 2, runs: 6, sends: 2, modelUsd: 2 },
      },
    });
    await use('set_agent_state', { agentId: agent.id, state: 'on' });
    const { assignment } = await use('start_assignment', {
      agentId: agent.id,
      goal: `Follow up with Dana Levi (${danaAddress}) about yesterday’s visit.`,
      idempotencyKey: `live-${run}`,
    });
    const assignmentId = assignment.id as string;
    const state = (wanted: string) =>
      until(`the assignment to be ${wanted}`, async () => {
        const now = await use('get_assignment', { assignmentId });
        if (['stopped', 'expired', 'needs_you'].includes(now.state) || errors.length)
          throw new Error(JSON.stringify({ now, errors: errors.map(String) }));
        return now.state === wanted ? now : undefined;
      });

    // The email reaches Dana's address, and she replies from it.
    const received = await until('the first email', async () => (await receivedAt(danaAddress))[0]);
    expect(received.from).toContain(address);
    await state('waiting');
    const answer = 'It went really well, thank you. The knee already feels better.';
    const replied = await resend<{ id: string }>('/emails', {
      method: 'POST',
      key: `dana-${run}`,
      body: JSON.stringify({
        from: `Dana Levi <${danaAddress}>`,
        to: [address],
        subject: `Re: ${received.subject}`,
        text: answer,
        headers: { 'In-Reply-To': received.message_id, References: received.message_id },
      }),
    });
    expect(replied.status, JSON.stringify(replied.body)).toBeLessThan(300);

    // The poll imports it, the reply wakes the assignment, and it answers and finishes.
    const done = await state('done');
    const thanks = await until('the second email', async () => (await receivedAt(danaAddress))[1]);
    const { items: actions } = await use('list_assignment_actions', { assignmentId });
    const { items: runs } = await use('list_assignment_runs', { assignmentId });
    const tools = actions.map((a: { tool: string; status: string }) => `${a.tool}: ${a.status}`);
    expect(tools).toEqual(expect.arrayContaining(['email_send: done', 'email_reply: done']));
    Object.assign(report, {
      first: { subject: received.subject, text: received.text },
      reply: answer,
      second: { subject: thanks.subject, text: thanks.text },
      outcome: done.outcome,
      actions: tools.reverse(),
      failed: actions.filter((action: { status: string }) => action.status === 'failed'),
      runs: runs
        .reverse()
        .map((r: { number: number; ending?: { kind: string }; modelUsd: number }) => ({
          number: r.number,
          ending: r.ending?.kind,
          usd: r.modelUsd,
        })),
    });

    // What Resend does with a key it has seen, and whether a send can be found without its answer.
    const count = async () => (await receivedAt(danaAddress)).length;
    const sent = requests.filter(({ path }) => /\/(?:send|reply)$/.test(path));
    const before = await count();
    const replays: unknown[] = [];
    for (const original of sent) {
      const again = await resend<{ id?: string }>(original.path, {
        method: 'POST',
        key: required(original.key),
        ...(original.body !== undefined && { body: original.body }),
      });
      replays.push({
        call: original.path.split('/').at(-1),
        first: original.status,
        again: again.status,
        sameEmailId: again.body?.id === original.id,
      });
    }
    await delay(20_000);
    const draft = sent.find(({ path }) => path.endsWith('/send'))?.path.replace(/\/send$/, '');
    const lookup = draft ? await resend<Record<string, unknown>>(draft) : undefined;
    Object.assign(report, {
      repeatedKey: { replays, emailsBefore: before, emailsAfter: await count() },
      lookupByDraft: {
        status: lookup?.status,
        fields: Object.keys(lookup?.body ?? {}),
        namesTheSentEmail: JSON.stringify(lookup?.body ?? {}).includes(sent[0]?.id ?? '-'),
      },
      requests: requests.map(({ path, status, key }) => ({
        call: path.replace(/[0-9a-f-]{36}/g, '…'),
        status,
        keyed: !!key,
      })),
    });
    if (process.env.RETAINER_AGENTS_LIVE_OUT)
      writeFileSync(process.env.RETAINER_AGENTS_LIVE_OUT, `${JSON.stringify(report, null, 2)}\n`);
    await client.close();
  }, 900_000);
});
