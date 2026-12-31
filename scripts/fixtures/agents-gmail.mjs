import assert from 'node:assert/strict';
import { createServer } from 'node:http';

const mailbox = 'owner@example.test';
const account = 'ca_agents-fixture';
export const gmailFixtureAuth = { apiKey: 'agents-fixture-key', authConfigId: 'ac_agents-fixture' };

/** A local mailbox behind the same Composio envelope the Gmail adapter uses. */
export async function startAgentsGmail() {
  let owner;
  let history = 100;
  const messages = new Map();
  const drafts = new Map();
  const sends = [];

  const remember = (id, threadId, headers, body, labels) => {
    const entry = {
      id,
      threadId,
      labelIds: labels,
      internalDate: String(Date.now()),
      payload: {
        mimeType: 'text/plain',
        headers: Object.entries(headers).map(([name, value]) => ({ name, value })),
        body: { data: Buffer.from(body).toString('base64url') },
      },
    };
    messages.set(id, { entry, history: ++history });
    return entry;
  };

  async function gmail({ endpoint, method, body, connected_account_id, user_id }) {
    assert.equal(connected_account_id, account);
    assert.equal(user_id, owner);
    const url = new URL(endpoint);
    assert.equal(url.origin, 'https://gmail.googleapis.com');
    assert.ok(url.pathname.startsWith('/gmail/v1/users/me/'));
    const path = url.pathname.slice('/gmail/v1/users/me/'.length);
    if (method === 'GET') {
      if (path === 'profile') return { emailAddress: mailbox, historyId: String(history) };
      if (path === 'history')
        return {
          historyId: String(history),
          history: [...messages.values()]
            .filter((message) => message.history > Number(url.searchParams.get('startHistoryId')))
            .map(({ entry }) => ({ messagesAdded: [{ message: { id: entry.id } }] })),
        };
      if (path === 'messages')
        return {
          messages: [...messages.values()].map(({ entry: { id, threadId } }) => ({ id, threadId })),
        };
      if (path.startsWith('messages/')) return messages.get(path.slice('messages/'.length))?.entry;
      if (path.startsWith('drafts/')) return drafts.get(path.slice('drafts/'.length));
    }
    if (method === 'POST' && path === 'drafts') {
      const n = drafts.size + sends.length + 1;
      const id = `draft-${n}`;
      const threadId = body.message.threadId ?? `thread-${n}`;
      const draft = { id, message: { id: `prepared-${n}`, threadId, raw: body.message.raw } };
      drafts.set(id, draft);
      return draft;
    }
    if (method === 'POST' && path === 'drafts/send') {
      const draft = drafts.get(body.id);
      if (!draft) return undefined;
      drafts.delete(body.id);
      const raw = Buffer.from(draft.message.raw, 'base64url').toString();
      const subject = /^Subject: (.*)$/m.exec(raw)?.[1]?.trim() ?? 'Follow-up';
      const recipient = /^To: (.*)$/m.exec(raw)?.[1]?.trim() ?? 'fixture@example.test';
      const id = `sent-${sends.length + 1}`;
      const { threadId } = draft.message;
      remember(
        id,
        threadId,
        { From: mailbox, To: recipient, Subject: subject, 'Message-ID': `<${id}@example.test>` },
        raw,
        ['SENT'],
      );
      sends.push({ id, threadId, raw });
      return { id, threadId };
    }
    throw new Error(`Unexpected Gmail fixture request ${method} ${path}`);
  }

  const server = createServer(async (request, response) => {
    function respond(status, data) {
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    }
    try {
      assert.equal(request.headers['x-api-key'], gmailFixtureAuth.apiKey);
      const url = new URL(request.url, 'http://fixture.invalid');
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
      if (url.pathname === '/api/v3.1/connected_accounts/link' && request.method === 'POST') {
        assert.equal(body.auth_config_id, gmailFixtureAuth.authConfigId);
        owner = body.user_id;
        return respond(200, {
          connected_account_id: account,
          redirect_url: 'https://connect.composio.dev/fixture',
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        });
      }
      if (url.pathname === `/api/v3.1/connected_accounts/${account}` && request.method === 'GET') {
        return respond(200, {
          id: account,
          user_id: owner,
          toolkit: { slug: 'gmail' },
          auth_config: { id: gmailFixtureAuth.authConfigId },
          is_disabled: false,
          status: 'ACTIVE',
          state: { val: { scope: 'https://mail.google.com/' } },
        });
      }
      assert.equal(url.pathname, '/api/v3.1/tools/execute/proxy');
      const data = await gmail(body);
      return respond(200, data === undefined ? { status: 404, data: {} } : { status: 200, data });
    } catch (error) {
      return respond(400, { error: { slug: 'fixture_request_rejected', message: error.message } });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, resolve);
  });
  return {
    port: server.address().port,
    mailbox,
    sends,
    receiveReply(threadId, text) {
      const id = `reply-${history + 1}`;
      return remember(
        id,
        threadId,
        {
          From: 'fixture@example.test',
          To: mailbox,
          Subject: 'Re: Confirm attendance',
          'Message-ID': `<${id}@example.test>`,
        },
        text,
        ['INBOX'],
      );
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
