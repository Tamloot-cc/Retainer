import { createEmulator, type Emulator } from 'emulate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GmailProvider } from './gmail-provider.js';

// Runs GmailProvider against vercel-labs/emulate's stateful Gmail API instead of
// hand-written fetch mocks, so requests and parsing are checked against a stateful
// server. The emulator has no users.getProfile route, so profile() stays covered
// by gmail-provider.test.ts only.
const mailbox = 'mailbox@example.com';
const signal = new AbortController().signal;
let google: Emulator;
const token = 'retainer-test-token';

async function gmail(path: string, init?: RequestInit) {
  const response = await fetch(`${google.url}/gmail/v1/users/me/${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  });
  expect(response.ok).toBe(true);
  return response.json();
}

function provider() {
  return new GmailProvider((path, query, signal) => {
    const target = new URL(`${google.url}/gmail/v1/users/me/${path}`);
    target.search = query.toString();
    return fetch(target, { signal, headers: { authorization: `Bearer ${token}` } });
  }, signal);
}

beforeAll(async () => {
  google = await createEmulator({
    service: 'google',
    port: 0,
    seed: {
      tokens: { [token]: { login: mailbox } },
      google: {
        users: [{ email: mailbox, name: 'Mailbox' }],
        messages: [
          {
            id: 'msgDana',
            user_email: mailbox,
            thread_id: 'thrDana',
            from: 'Dana <dana@example.com>',
            to: mailbox,
            subject: 'Quarterly plan',
            body_text: 'Here is the plan we discussed.',
            label_ids: ['INBOX'],
            date: '2030-03-10T10:00:00.000Z',
          },
          {
            id: 'msgDraft',
            user_email: mailbox,
            thread_id: 'thrDraft',
            from: mailbox,
            to: 'dana@example.com',
            subject: 'Unsent',
            body_text: 'Not sent yet.',
            label_ids: ['DRAFT'],
            date: '2030-03-10T11:00:00.000Z',
          },
        ],
      },
    },
  });
});

afterAll(() => google?.close());

describe('GmailProvider against the Gmail emulator', () => {
  it('lists messages in a scan window', async () => {
    const from = Date.parse('2030-03-10T00:00:00Z');
    const page = await provider().listMessages(from, from + 86_400_000);
    expect(page.messages.map((message) => message.id).sort()).toEqual(['msgDana', 'msgDraft']);
    await expect(provider().listMessages(0, Date.parse('2030-01-01T00:00:00Z'))).resolves.toEqual({
      messages: [],
    });
  });

  it('reads a qualifying message and skips drafts', async () => {
    const qualified = await provider().qualifiedMessage('msgDana', async () => true);
    expect(qualified).toMatchObject({
      kind: 'ok',
      value: {
        messageId: 'msgDana',
        threadId: 'thrDana',
        occurredAt: '2030-03-10T10:00:00.000Z',
        body: expect.stringContaining('Here is the plan we discussed.'),
      },
    });
    await expect(provider().qualifiedMessage('msgDraft', async () => true)).resolves.toEqual({
      kind: 'ineligible',
    });
    await expect(provider().metadata('missing1')).resolves.toEqual({
      kind: 'message_unavailable',
    });
  });

  it('picks up a newly delivered message through history', async () => {
    // emulate 0.15 has no users.getProfile route, so take the baseline from history itself.
    const { historyId } = (await gmail('history?startHistoryId=1')) as { historyId: string };
    const raw = Buffer.from(
      `From: Lee <lee@example.com>\r\nTo: ${mailbox}\r\nSubject: Follow up\r\n\r\nChecking in.`,
    ).toString('base64url');
    const inserted = (await gmail('messages', {
      method: 'POST',
      body: JSON.stringify({ raw, labelIds: ['INBOX'] }),
    })) as { id: string };
    const changes = await provider().history(historyId);
    expect(changes).toMatchObject({ kind: 'ok' });
    if (changes.kind === 'ok') expect(changes.value.candidateIds).toContain(inserted.id);
  });
});
