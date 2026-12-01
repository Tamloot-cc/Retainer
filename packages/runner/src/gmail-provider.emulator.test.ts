import { describe, expect, it } from 'vitest';
import { gmailProviderFor, useGoogleEmulator } from './google-emulator-test-fixture.js';

// Runs GmailProvider against vercel-labs/emulate's stateful Gmail API instead of
// hand-written fetch mocks. The emulator has no users.getProfile route, so
// profile() stays covered by gmail-provider.test.ts only.
const mailbox = 'mailbox@example.com';
const { transport } = useGoogleEmulator(mailbox, {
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
});
const provider = gmailProviderFor(transport);

async function gmail(path: string, init?: RequestInit) {
  const response = await transport(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, {
    ...init,
    headers: { 'content-type': 'application/json' },
  });
  expect(response.ok).toBe(true);
  return response.json();
}

describe('GmailProvider against the Gmail emulator', () => {
  it('lists messages in a scan window', async () => {
    const from = Date.parse('2030-03-10T00:00:00Z');
    const page = await provider.listMessages(from, from + 86_400_000);
    expect(page.messages.map((message) => message.id).sort()).toEqual(['msgDana', 'msgDraft']);
    await expect(provider.listMessages(0, Date.parse('2030-01-01T00:00:00Z'))).resolves.toEqual({
      messages: [],
    });
  });

  it('reads a qualifying message and skips drafts', async () => {
    await expect(provider.qualifiedMessage('msgDana', async () => true)).resolves.toMatchObject({
      kind: 'ok',
      value: {
        messageId: 'msgDana',
        threadId: 'thrDana',
        occurredAt: '2030-03-10T10:00:00.000Z',
        body: expect.stringContaining('Here is the plan we discussed.'),
      },
    });
    await expect(provider.qualifiedMessage('msgDraft', async () => true)).resolves.toEqual({
      kind: 'ineligible',
    });
    await expect(provider.metadata('missing1')).resolves.toEqual({
      kind: 'message_unavailable',
    });
  });

  it('picks up a newly delivered message through history', async () => {
    // No users.getProfile in emulate 0.15, so take the baseline from history itself.
    const { historyId } = (await gmail('history?startHistoryId=1')) as { historyId: string };
    const raw = Buffer.from(
      `From: Lee <lee@example.com>\r\nTo: ${mailbox}\r\nSubject: Follow up\r\n\r\nChecking in.`,
    ).toString('base64url');
    const inserted = (await gmail('messages', {
      method: 'POST',
      body: JSON.stringify({ raw, labelIds: ['INBOX'] }),
    })) as { id: string };
    await expect(provider.history(historyId)).resolves.toMatchObject({
      kind: 'ok',
      value: { candidateIds: expect.arrayContaining([inserted.id]) },
    });
  });
});
