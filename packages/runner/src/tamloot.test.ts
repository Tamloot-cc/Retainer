import { defineExtension } from '@retainer/extension';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { tamlootParticipants, tamlootSummary } from './tamloot.js';
import { tamlootManifest, tamlootRevision, tamlootSession } from './tamloot-contract.js';
import { TamlootProvider } from './tamloot-provider.js';

describe('Tamloot release and provider boundaries', () => {
  it('pins member scope, integration attribution, everyone default and managed task fields', () => {
    const manifest = tamlootManifest({
      packageDigest: 'a'.repeat(64),
      handlerDigest: 'b'.repeat(64),
      runtimeContract: 1,
    });
    expect(manifest).toMatchObject({
      connection: 'member',
      requestedActor: 'integration',
      createPeople: 'everyone',
      onSourceDelete: 'retract',
    });
    expect(manifest.settings.createPeople.default).toBe('everyone');
    expect(manifest.settings.createPeople.options).toEqual(['everyone', 'never', 'known_only']);
    expect(manifest.settings.apiKey.level).toBe('connection');
    expect(manifest.source).toMatchObject({ event: 'meeting', people: 'person', tasks: 'task' });
    expect(() => defineExtension({ ...manifest, bindings: [] })).toThrow('write event binding');
  });
  it('rejects unsafe JSON revisions and preserves long notes in source order', () => {
    expect(tamlootRevision.parse(123)).toBe('123');
    expect(tamlootRevision.safeParse(Number.MAX_SAFE_INTEGER + 1).success).toBe(false);
    expect(tamlootRevision.safeParse('123').success).toBe(false);
    const content = 'a'.repeat(25000);
    expect(
      tamlootSummary([
        { title: 'First', content },
        { title: null, content: 'Last' },
      ]),
    ).toBe(`## First\n\n${content}\n\nLast`);
    expect(tamlootSession.safeParse({ data: { revision: -1 } }).success).toBe(false);
  });
  it('keeps one participant per contact, with usable phones', () => {
    const session = tamlootSession.parse({
      data: {
        id: '12345678-1234-4234-8234-123456789abc',
        revision: 1,
        session_date: '2026-12-01T10:00:00Z',
        title: null,
        recording_status: 'completed',
        notes: [],
        participants: [
          {
            name: 'Dana',
            emails: ['Dana@Example.test', 'dana@home.test'],
            phones: ['\u202a+972 50-123-4567\u202c', 'ask Noa', '*1234'],
          },
          { name: 'Noa', emails: [], phones: ['050-7654321', '611 1234'] },
          { name: 'Only a name', emails: [] },
        ],
      },
    });
    expect(tamlootParticipants(session.data)).toEqual([
      {
        email: 'dana@example.test',
        otherEmails: ['dana@home.test'],
        phones: ['+972501234567'],
        name: 'Dana',
        contacted: false,
      },
      { phones: ['0507654321', '6111234'], name: 'Noa', contacted: false },
    ]);
  });
  it('uses the fixed origin, rejects redirects and never exposes response bodies', async () => {
    const calls: unknown[] = [];
    const transport: typeof fetch = async (url, init) => {
      calls.push({
        url: String(url),
        redirect: init?.redirect,
        authorization: new Headers(init?.headers).get('authorization'),
      });
      return Response.json({ secret: 'do not expose' }, { status: 401 });
    };
    const provider = new TamlootProvider('private-key', new AbortController().signal, transport, {
      pacingMs: 0,
    });
    await expect(provider.request('/v1/me', z.unknown())).rejects.toMatchObject({
      code: 'provider_unauthorized',
      message: 'provider_unauthorized',
    });
    expect(calls).toEqual([
      {
        url: 'https://api.tamloot.cc/v1/me',
        redirect: 'error',
        authorization: 'Bearer private-key',
      },
    ]);
    await expect(provider.request('https://attacker.test', z.unknown())).rejects.toMatchObject({
      code: 'invalid_provider_path',
    });
  });
  it('honors rate limits and distinguishes cursor expiry from definitive session deletion', async () => {
    for (const [path, status, code] of [
      ['/v1/changes', 410, 'provider_cursor_expired'],
      ['/v1/sessions/12345678-1234-1234-1234-123456789abc', 404, 'provider_session_deleted'],
      ['/v1/me', 429, 'provider_rate_limited'],
    ] as const) {
      const provider = new TamlootProvider(
        'key',
        new AbortController().signal,
        async () => Response.json({}, { status, headers: { 'retry-after': '120' } }),
        { pacingMs: 0 },
      );
      await expect(provider.request(path, z.unknown())).rejects.toMatchObject({
        code,
        ...(status === 429 ? { retry: true, retryAfterSeconds: 120 } : {}),
      });
    }
  });
  it('rejects oversized and malformed provider bodies', async () => {
    for (const body of ['not json', 'x'.repeat(2 * 1024 * 1024 + 1)]) {
      const provider = new TamlootProvider(
        'key',
        new AbortController().signal,
        async () => new Response(body),
        { pacingMs: 0 },
      );
      await expect(provider.request('/v1/me', z.unknown())).rejects.toMatchObject({
        code: body.length > 100 ? 'provider_content_too_large' : 'provider_invalid_response',
      });
    }
  });
});
