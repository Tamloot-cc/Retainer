import { describe, expect, it, vi } from 'vitest';
import { gmailProviderFor } from './google-emulator-test-fixture.js';

const signal = new AbortController().signal;
const id = '18a0';
const threadId = '18b0';
const historyId = '18446744073709551615';

const providerFor = (transport: typeof fetch) => gmailProviderFor(transport, signal);

function respond(body: unknown, status = 200) {
  return vi.fn<typeof fetch>().mockImplementation(async () => Response.json(body, { status }));
}

describe('GmailProvider', () => {
  it('reads the profile through the Gmail mailbox reader', async () => {
    const fetch = respond({ emailAddress: 'mailbox@example.com', historyId });
    const provider = providerFor(fetch);
    await expect(provider.profile()).resolves.toEqual({
      emailAddress: 'mailbox@example.com',
      historyId,
    });
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      'https://gmail.googleapis.com/gmail/v1/users/me/profile?fields=emailAddress%2ChistoryId',
    );
  });

  it('rounds a scan window outward and sends the original page token as data', async () => {
    const fetch = respond({ messages: [{ id, threadId }], nextPageToken: 'next+/=' });
    const provider = providerFor(fetch);
    await expect(
      provider.listMessages(1700000000000, 1700000002001, 'next+/=&q=bypass'),
    ).resolves.toEqual({
      messages: [{ id, threadId }],
      nextPageToken: 'next+/=',
    });
    const [target] = fetch.mock.calls[0] ?? [];
    const url = new URL(String(target));
    expect(url.pathname).toBe('/gmail/v1/users/me/messages');
    expect(url.searchParams.getAll('q')).toEqual(['after:1699999999 before:1700000003']);
    expect(url.searchParams.get('pageToken')).toBe('next+/=&q=bypass');
    expect(url.searchParams.get('includeSpamTrash')).toBe('false');
    fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(provider.listMessages(0, 2000)).resolves.toEqual({ messages: [] });
    expect(new URL(String(fetch.mock.calls[1]?.[0])).searchParams.get('q')).toBe('before:2');
    await expect(provider.listMessages(1, 1)).rejects.toMatchObject({
      code: 'provider_invalid_request',
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('reads only selected message headers and strips unexpected content', async () => {
    const headers = [
      { name: 'from', value: 'Dana <dana@example.com>' },
      { name: 'To', value: 'mailbox@example.com' },
    ];
    const fetch = respond({
      id,
      threadId,
      internalDate: '1700000000001',
      labelIds: ['DRAFT'],
      snippet: 'private body',
      payload: {
        headers: [...headers, { name: 'Bcc', value: 'ignored@example.com' }],
        body: { data: 'private attachment' },
      },
    });
    const provider = providerFor(fetch);
    await expect(provider.metadata(id)).resolves.toEqual({
      kind: 'ok',
      value: {
        id,
        threadId,
        internalDate: 1700000000001,
        labelIds: ['DRAFT'],
        payload: { headers },
      },
    });
    const url = new URL(String(fetch.mock.calls[0]?.[0]));
    expect(url.pathname).toBe(`/gmail/v1/users/me/messages/${id}`);
    expect(url.searchParams.get('format')).toBe('METADATA');
    expect(url.searchParams.getAll('metadataHeaders')).toEqual([
      'From',
      'To',
      'Subject',
      'Date',
      'Message-ID',
    ]);
    await expect(provider.metadata('../profile')).rejects.toMatchObject({
      code: 'provider_invalid_request',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(provider.metadata('different-id')).rejects.toMatchObject({
      code: 'provider_identity_mismatch',
    });
  });

  it('checks the parsed From and To before fetching a body and excludes quotes and attachments', async () => {
    const headers = [
      { name: 'From', value: '"Dana, Sales" <DANA@example.com>' },
      { name: 'To', value: 'Team: billing@example.com, support@example.com;' },
      { name: 'Cc', value: 'cc@example.com' },
      { name: 'Subject', value: 'Renewal' },
      { name: 'Date', value: 'Fri, 12 Nov 2021 10:00:00 +0000' },
      { name: 'Message-ID', value: '<message@example.com>' },
    ];
    const metadata = { id, threadId, internalDate: '1700000000001', payload: { headers } };
    const fetch = respond(metadata);
    const provider = providerFor(fetch);
    const qualifies = vi.fn(async () => false);
    await expect(provider.qualifiedMessage(id, qualifies)).resolves.toEqual({ kind: 'ineligible' });
    expect(qualifies).toHaveBeenCalledWith(
      {
        from: ['dana@example.com'],
        to: ['billing@example.com', 'support@example.com'],
      },
      '2023-11-14T22:13:20.001Z',
      threadId,
    );
    expect(fetch).toHaveBeenCalledTimes(1);

    qualifies.mockResolvedValueOnce(true);
    fetch.mockResolvedValueOnce(Response.json(metadata));
    const part = (mimeType: string, value: string) => ({
      mimeType,
      body: { data: Buffer.from(value).toString('base64url') },
    });
    fetch.mockResolvedValueOnce(
      Response.json({
        ...metadata,
        labelIds: ['SENT'],
        payload: {
          ...metadata.payload,
          mimeType: 'multipart/mixed',
          parts: [
            part(
              'text/html',
              '<p>My &amp; your update</p><img src="https://example.com/pixel"><blockquote>Previous private email</blockquote>',
            ),
            { ...part('text/plain', 'Private attachment'), filename: 'private.txt' },
            { mimeType: 'message/rfc822', parts: [part('text/plain', 'Attached forwarded email')] },
          ],
        },
      }),
    );
    await expect(provider.qualifiedMessage(id, qualifies)).resolves.toEqual({
      kind: 'ok',
      value: {
        body: 'My & your update',
        messageId: id,
        threadId,
        sent: true,
        from: ['dana@example.com'],
        to: ['billing@example.com', 'support@example.com'],
        subject: 'Renewal',
        occurredAt: '2023-11-14T22:13:20.001Z',
        originalDate: '2021-11-12T10:00:00.000Z',
        rfcMessageId: '<message@example.com>',
      },
    });
  });

  it('only checks eligible in-window messages and rejects an envelope changed by the full read', async () => {
    const headers = [{ name: 'From', value: 'dana@example.com' }];
    const metadata = { id, threadId, internalDate: '1700000000001', payload: { headers } };
    const fetch = respond(metadata);
    const provider = providerFor(fetch);
    const qualifies = vi.fn(async () => true);
    await expect(
      provider.qualifiedMessage(id, qualifies, { from: 1700000000002 }),
    ).resolves.toEqual({ kind: 'ineligible' });
    fetch.mockResolvedValueOnce(Response.json({ ...metadata, labelIds: ['DRAFT'] }));
    await expect(provider.qualifiedMessage(id, qualifies)).resolves.toEqual({ kind: 'ineligible' });
    fetch.mockResolvedValueOnce(
      Response.json({
        ...metadata,
        payload: { headers: [{ name: 'Cc', value: 'dana@example.com' }] },
      }),
    );
    await expect(provider.qualifiedMessage(id, qualifies)).resolves.toEqual({ kind: 'ineligible' });
    expect(qualifies).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(Response.json(metadata));
    fetch.mockResolvedValueOnce(
      Response.json({
        ...metadata,
        payload: {
          mimeType: 'text/plain',
          headers: [{ name: 'From', value: 'other@example.com' }],
        },
      }),
    );
    await expect(provider.qualifiedMessage(id, qualifies)).rejects.toThrow(
      /^provider_identity_mismatch$/,
    );
  });

  it('keeps history IDs as strings and deduplicates changed message candidates', async () => {
    const nextHistory = '18446744073709551616';
    const fetch = respond({
      historyId: nextHistory,
      nextPageToken: 'next',
      history: [
        { messagesAdded: [{ message: { id } }], labelsAdded: [{ message: { id } }] },
        {
          labelsRemoved: [{ message: { id: '18a1' } }],
          messagesDeleted: [{ message: { id: '18a2' } }],
        },
      ],
    });
    const provider = providerFor(fetch);
    await expect(provider.history(historyId, 'current')).resolves.toEqual({
      kind: 'ok',
      value: { historyId: nextHistory, nextPageToken: 'next', candidateIds: [id, '18a1'] },
    });
    const url = new URL(String(fetch.mock.calls[0]?.[0]));
    expect(url.searchParams.get('startHistoryId')).toBe(historyId);
    expect(url.searchParams.get('pageToken')).toBe('current');
    fetch.mockResolvedValueOnce(Response.json({ historyId: nextHistory }));
    await expect(provider.history(nextHistory)).resolves.toEqual({
      kind: 'ok',
      value: { historyId: nextHistory, nextPageToken: undefined, candidateIds: [] },
    });
  });

  it('distinguishes an expired cursor from a missing message and permission errors', async () => {
    const fetch = respond({ error: { code: 404 } }, 404);
    const provider = providerFor(fetch);
    await expect(provider.history(historyId)).resolves.toEqual({ kind: 'history_expired' });
    await expect(provider.metadata(id)).resolves.toEqual({ kind: 'message_unavailable' });
    fetch.mockResolvedValueOnce(
      Response.json({ error: { code: 'connection_not_found' } }, { status: 404 }),
    );
    await expect(provider.history(historyId)).rejects.toThrow(/^provider_connection_unavailable$/);
    fetch.mockResolvedValueOnce(
      Response.json({ error: { code: 'invalid_credentials' } }, { status: 424 }),
    );
    await expect(provider.metadata(id)).rejects.toThrow(/^provider_connection_unavailable$/);
    fetch.mockResolvedValueOnce(Response.json({}, { status: 401 }));
    await expect(provider.history(historyId)).rejects.toMatchObject({
      code: 'provider_unauthorized',
    });
    fetch.mockResolvedValueOnce(
      Response.json({ error: { errors: [{ reason: 'userRateLimitExceeded' }] } }, { status: 403 }),
    );
    await expect(provider.history(historyId)).rejects.toMatchObject({
      code: 'provider_rate_limited',
      retry: true,
    });
    fetch.mockResolvedValueOnce(Response.json({}, { status: 403 }));
    await expect(provider.profile()).rejects.toMatchObject({
      code: 'provider_forbidden',
      retry: false,
    });
  });

  it('retries a request that reaches its own time limit', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
    try {
      const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
        init?.signal?.throwIfAborted();
        return Response.json({});
      });
      await expect(providerFor(fetch).history(historyId)).rejects.toMatchObject({
        code: 'provider_unavailable',
        retry: true,
      });
    } finally {
      timeout.mockRestore();
    }
  });

  it('caps response reads and keeps invalid response details out of diagnostics', async () => {
    const fetch = respond({ emailAddress: 'private@example.com', historyId: 'secret-invalid-id' });
    const provider = providerFor(fetch);
    await expect(provider.profile()).rejects.toThrow(/^provider_invalid_response$/);
    fetch.mockResolvedValueOnce(new Response('x'.repeat(4 * 1024 * 1024 + 1)));
    await expect(provider.profile()).rejects.toThrow(/^provider_content_too_large$/);
  });
});
