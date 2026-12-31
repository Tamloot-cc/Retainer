import { randomBytes } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { ORIGIN, startAccountsApp } from './accounts.js';
import { type AgentWorld, agentWorld } from './agents.js';
import { callTool, type McpTestClient } from './app.js';
import type { TestDatabase } from './db.js';
import type { TestMember } from './members.js';
import { connect, fetchClientMetadata } from './oauth.js';

/**
 * A workspace with agents, served in accounts mode, and the clients a member
 * connects to it: an MCP app and the CLI. `off` serves the same workspace as a
 * server without RETAINER_AGENTS.
 */
export async function agentClients(
  db: TestDatabase,
  options: {
    off?: boolean;
    world?: AgentWorld;
    /** What else the server has, such as an address for pages. */
    deps?: Parameters<typeof startAccountsApp>[1];
  } = {},
) {
  const w: AgentWorld = options.world ?? (await agentWorld(db));
  const app = startAccountsApp(db, {
    mail: true,
    fetchClientMetadata,
    ...options.deps,
    ...(!options.off && { agents: { service: w.agents, runtime: () => w.runtime } }),
  });
  const signIn = (member: TestMember) =>
    app.signIn({ sub: member.id, email: member.email, name: member.name });

  /** An MCP app the member connected, with or without "Can act for me". */
  async function mcp(member: TestMember, trust: boolean): Promise<McpTestClient> {
    const { cookie } = await signIn(member);
    const { access_token: token } = await connect(app.accounts, {
      cookie,
      workspaceId: w.workspaceId,
      scope: 'read write',
      trust,
    });
    const client = new Client({ name: 'agents-test', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
        fetch: (url, init) => Promise.resolve(app.api.request(url.toString(), init)),
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    return Object.assign(client, {
      call: <T = any>(name: string, args?: Record<string, unknown>) =>
        callTool<T>(client, name, args),
    });
  }

  /** The member's CLI login. `unattended` opens a window for one. */
  async function cli(member: TestMember, trust: boolean) {
    const { cookie, userId } = await signIn(member);
    const { access_token: token } = await connect(app.accounts, {
      cookie,
      trust,
      clientId: 'retainer-cli',
      redirectUri: 'http://127.0.0.1:58374/callback',
      scope: 'read offline_access',
      resource: `${ORIGIN}/cli`,
      state: `${randomBytes(32).toString('base64url')}.VGVzdCBNYWM`,
    });
    const headers = {
      authorization: `Bearer ${token}`,
      'x-retainer-workspace': w.workspaceId,
      'content-type': 'application/json',
    };
    const request = (path: string, body?: unknown) =>
      app.api.request(`${ORIGIN}${path}`, {
        headers,
        ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      });
    async function unattended() {
      const response = await app.accounts.request(`${ORIGIN}/account/cli/approvals`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          workspaceIds: [w.workspaceId],
          unattended: true,
          reason: 'Run the agents overnight',
        }),
      });
      const { id } = (await response.json()) as { id: string };
      // The browser suite approves with a real passkey; start from that state.
      await db.owner.begin(async (tx) => {
        await tx`update cli_approvals set status='approved',decided_at=now(),decided_by=${userId},
          expires_at=now()+interval '2 hours' where id=${id}`;
        await tx`insert into cli_windows(approval_id,recipient,origin)
          values(${id},${member.email},${ORIGIN})`;
      });
      return id;
    }
    return { request, unattended, token };
  }
  return { w, app, signIn, mcp, cli };
}
