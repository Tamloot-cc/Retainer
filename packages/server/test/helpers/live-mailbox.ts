import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { getRequestListener } from '@hono/node-server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createAgentApp } from '@retainer/agent/runtime';
import { executeResendInbox } from '@retainer/runner/resend-inbox';
import { RESEND_INBOX, resendInboxManifest } from '@retainer/runner/resend-inbox-contract';
import { expect } from 'vitest';
import { bindAgentAccounts } from '../../src/agents/definition.js';
import { FunctionQueue } from '../../src/agents/functions.js';
import { extensionMailboxes } from '../../src/agents/mail.js';
import { AgentRuntime } from '../../src/agents/runtime.js';
import { Agents } from '../../src/agents/service.js';
import { codeSurface } from '../../src/agents/surface.js';
import { AgentTriggers } from '../../src/agents/triggers.js';
import { AgentChecks } from '../../src/agents/versions.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { discoverJobWorkspaces, JobEngine } from '../../src/job-runtime/engine.js';
import { jobRules } from '../../src/jobs/rules.js';
import { agentToolHost } from '../../src/mcp/agent-tools.js';
import { AgentCodeWorker } from '../../src/worker/agent-code.js';
import { AgentWorker, HttpAgentRunDriver } from '../../src/worker/agents.js';
import { ExecutionRegistry, ExtensionExecutor } from '../../src/worker/extensions.js';
import { ORIGIN, startAccountsApp } from './accounts.js';
import { runnerFor } from './agent-code-runner.js';
import { ROLE_SECRET } from './agent-role.js';
import { required } from './agents.js';
import { callTool } from './app.js';
import type { TestDatabase } from './db.js';
import { addMember, workspaceWithMembers } from './members.js';
import { testRunTokens } from './model.js';
import { connect, fetchClientMetadata } from './oauth.js';

export const address = process.env.RETAINER_AGENTS_LIVE_INBOX ?? '';
const RESEND = 'https://api.resend.com';

type Sent = { method: string; path: string; key: string | null; body: string | undefined };

/** Resend's API as the operator, outside Retainer. */
export async function resend<T>(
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
export async function receivedAt(to: string) {
  const { body } = await resend<{ data: Received[] }>('/emails/receiving?limit=50');
  const mine = body.data.filter((email) => email.to.some((one) => one.includes(to))).reverse();
  return Promise.all(
    mine.map(async ({ id }) => (await resend<Received>(`/emails/receiving/${id}`)).body),
  );
}

export async function until<T>(what: string, read: () => Promise<T | undefined>, minutes = 5) {
  for (const end = Date.now() + minutes * 60_000; Date.now() < end; await delay(2000)) {
    const value = await read();
    if (value !== undefined) return value;
  }
  throw new Error(`gave up waiting for ${what}`);
}

/**
 * A workspace whose mailbox is the real inbox, served as deployed: the agent
 * worker, the code worker and the extension queue run, and a member's MCP app
 * is connected. Creates and deletes nothing at Resend.
 */
export async function liveMailbox(db: TestDatabase) {
  const domain = required(address.split('@')[1]);
  const inbox = await resend<{ id: string }>(`/inboxes/${address}`);
  expect(inbox.status, JSON.stringify(inbox.body)).toBe(200);
  const stop = new AbortController();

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
  const executor = new ExtensionExecutor({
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
  const mailboxes = extensionMailboxes(sql, catalog.runtime, executor.queue);
  const engine = new JobEngine(sql, 'agents-test-ending-secret-0123456789', {
    bindMailbox: bindAgentAccounts(mailboxes),
    rules: jobRules,
  });
  const tools = agentToolHost(sql, {});
  const app = startAccountsApp(db, {
    fetchClientMetadata,
    extensionCatalog: catalog,
    extensionActivation: activation,
    runTokens: tokens,
    inboxDomain: domain,
    agents: {
      service: new Agents(sql, mailboxes, { host: tools }),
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
    triggers: new AgentTriggers(sql, mailboxes),
    tokens,
    driver: new HttpAgentRunDriver('http://agent.test', ROLE_SECRET, ((
      input: string | URL | Request,
      init?: RequestInit,
    ) => Promise.resolve(role.request(new URL(String(input)).pathname, init))) as typeof fetch),
    onError: (error) => errors.push(error),
  });
  // The sandbox reaches the server over a real port, as a runner does.
  const server = createServer(getRequestListener(app.api.fetch));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const code = new AgentCodeWorker({
    discover: (limit, after) => discoverJobWorkspaces(db.owner, limit, after),
    functions: new FunctionQueue(sql),
    checks: new AgentChecks(sql, { mailboxes }),
    tokens,
    fail: (lease, reason, message) => engine.fail(lease, reason, message),
    surface: (id, definition) => codeSurface({ sql, host: tools }, id, definition),
    runner: runnerFor(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    concurrency: 2,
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
  const running: Promise<unknown>[] = [
    executor.run({ onError: (error) => errors.push(error) }),
    worker.run({ signal: stop.signal }),
    code.run({ signal: stop.signal }),
  ];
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

  await until('the mailbox to be ready', async () => {
    const [job] =
      await db.owner`select status from extension_jobs where installation_id=${accountId}
      and function_id=${RESEND_INBOX.setup} and status='succeeded'`;
    return job;
  });
  const end = async () => {
    stop.abort();
    executor.stop();
    await Promise.allSettled(running);
    await client.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  return { workspaceId, ada, sql, accountId, domain, client, use, errors, requests, end };
}
