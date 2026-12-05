import { createHash, randomBytes } from 'node:crypto';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFileServer, FileTickets, LocalFileStorage } from './local.js';

const key = randomBytes(32),
  objectKey = 'a'.repeat(64),
  bytes = Buffer.from('private transcript fixture');
const metadata = {
  name: 'transcript.txt',
  mediaType: 'text/plain',
  bytes: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex'),
};
let directory: string,
  origin: string,
  storage: LocalFileStorage,
  server: ReturnType<typeof createFileServer>;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'retainer-file-test-'));
  server = createFileServer({ directory, key });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing address');
  origin = `http://127.0.0.1:${address.port}`;
  storage = new LocalFileStorage(origin, key);
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(directory, { recursive: true, force: true });
});
describe('dedicated byte service with real local storage', () => {
  it('validates exact immutable upload, serves bounded attachment downloads, and leaves no overwrite capability', async () => {
    const upload = await storage.upload(objectKey, metadata);
    expect(
      (await fetch(upload.url, { method: 'PUT', headers: upload.headers, body: bytes })).status,
    ).toBe(201);
    expect(await storage.head(objectKey)).toEqual({
      bytes: bytes.length,
      sha256: metadata.sha256,
      mediaType: metadata.mediaType,
    });
    expect(
      (await fetch(upload.url, { method: 'PUT', headers: upload.headers, body: bytes })).status,
    ).toBe(409);
    const download = await storage.download(objectKey, metadata),
      response = await fetch(download.url);
    expect(response.headers.get('content-disposition')).toMatch(/^attachment;/);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await response.text()).toBe(bytes.toString());
    expect(new Date(download.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(60000);
  });
  it('revokes old object bytes and blocks late signed uploads with a zero-byte tombstone', async () => {
    const late = await storage.upload(objectKey, metadata);
    await storage.erase(objectKey);
    expect(await storage.head(objectKey)).toBeNull();
    expect(await readFile(join(directory, objectKey))).toHaveLength(0);
    expect(
      (await fetch(late.url, { method: 'PUT', headers: late.headers, body: bytes })).status,
    ).toBe(409);
    await expect(access(join(directory, `${objectKey}.metadata`))).rejects.toThrow();
  });
  it('repairs a crash between linking the bytes and publishing the metadata on an exact retry', async () => {
    const partial = 'd'.repeat(64);
    await writeFile(join(directory, partial), bytes);
    expect(await storage.head(partial)).toBeNull();

    const different = Buffer.alloc(bytes.length);
    const other = await storage.upload(partial, {
      ...metadata,
      sha256: createHash('sha256').update(different).digest('hex'),
    });
    expect(
      (await fetch(other.url, { method: 'PUT', headers: other.headers, body: different })).status,
    ).toBe(409);
    expect(await storage.head(partial)).toBeNull();

    const retry = await storage.upload(partial, metadata);
    const statuses = await Promise.all(
      Array.from(
        { length: 2 },
        async () =>
          (await fetch(retry.url, { method: 'PUT', headers: retry.headers, body: bytes })).status,
      ),
    );
    expect(statuses.sort()).toEqual([201, 409]);
    expect(await storage.head(partial)).toMatchObject({
      sha256: metadata.sha256,
      mediaType: metadata.mediaType,
    });
  });

  it('rejects altered destinations, unsigned requests, unexpected bytes and expired tickets', async () => {
    const other = 'b'.repeat(64),
      upload = await storage.upload(other, metadata);
    expect((await fetch(`${origin}/objects/${other}`)).status).toBe(400);
    expect(
      (
        await fetch(upload.url.replace(other, 'c'.repeat(64)), {
          method: 'PUT',
          headers: upload.headers,
          body: bytes,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(upload.url, {
          method: 'PUT',
          headers: upload.headers,
          body: Buffer.from('wrong'),
        })
      ).status,
    ).toBe(400);
    expect(await storage.head(other)).toBeNull();
    const tickets = new FileTickets(key);
    expect(() =>
      tickets.verify(
        tickets.sign({
          version: 1,
          action: 'download',
          key: other,
          expires: Date.now() - 1,
          metadata,
        }),
        'download',
      ),
    ).toThrow('expired');
    await expect(storage.upload('../bad', metadata)).rejects.toThrow();
  });
});

describe('recording audio (recording spec §5.2, §5.6)', () => {
  const hex = () => randomBytes(32).toString('hex');
  const sha = (value: Buffer) => createHash('sha256').update(value).digest('hex');
  async function put(value: Buffer, seconds = 3600) {
    const objectKey = hex();
    const signed = await storage.uploadLong(
      objectKey,
      { mediaType: 'audio/webm', bytes: value.length, sha256: sha(value) },
      seconds,
    );
    expect(new Date(signed.expiresAt).getTime() - Date.now()).toBeGreaterThan((seconds - 5) * 1000);
    const response = await fetch(signed.url, {
      method: 'PUT',
      headers: signed.headers,
      body: value,
    });
    expect(response.status).toBe(201);
    return { key: objectKey, bytes: value.length, sha256: sha(value) };
  }

  it('signs part uploads for up to an hour, which never overwrite, and refuses longer', async () => {
    const value = Buffer.from('part zero');
    const part = await put(value);
    const again = await storage.uploadLong(
      part.key,
      { mediaType: 'audio/webm', bytes: part.bytes, sha256: part.sha256 },
      60,
    );
    expect(
      (await fetch(again.url, { method: 'PUT', headers: again.headers, body: value })).status,
    ).toBe(409);
    await expect(
      storage.uploadLong(
        hex(),
        { mediaType: 'audio/webm', bytes: part.bytes, sha256: part.sha256 },
        3601,
      ),
    ).rejects.toThrow('lifetime');
    // A file ticket still lasts at most five minutes; a recording ticket cannot pass for one.
    const tickets = new FileTickets(key);
    const long = tickets.sign({
      version: 2,
      action: 'download',
      key: part.key,
      expires: Date.now() + 1800_000,
      object: { mediaType: 'audio/webm', bytes: value.length },
    });
    expect(() => tickets.verify(long, 'download')).toThrow();
    expect(tickets.verifyAny(long, 'download')).toMatchObject({ version: 2 });
  });

  it('joins parts in order into one object, and serves it inline with byte ranges', async () => {
    const values = [Buffer.from('first-'), Buffer.from('second-'), Buffer.from('third')];
    const parts = [];
    for (const value of values) parts.push(await put(value));
    const target = hex();
    const whole = Buffer.concat(values);
    expect(await storage.join(parts, target, 'audio/webm')).toEqual({
      ok: true,
      bytes: whole.length,
      // Not audio: nothing to measure.
      durationMs: null,
      sha256: sha(whole),
    });
    const playback = await storage.downloadLong(
      target,
      { mediaType: 'audio/webm', bytes: whole.length },
      3600,
    );
    const full = await fetch(playback.url);
    expect(full.headers.get('content-type')).toBe('audio/webm');
    expect(full.headers.get('content-disposition')).toBe('inline');
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(Buffer.from(await full.arrayBuffer())).toEqual(whole);
    const range = await fetch(playback.url, { headers: { range: 'bytes=6-12' } });
    expect(range.status).toBe(206);
    expect(range.headers.get('content-range')).toBe(`bytes 6-12/${whole.length}`);
    expect(await range.text()).toBe('second-');
    const tail = await fetch(playback.url, { headers: { range: 'bytes=-5' } });
    expect(await tail.text()).toBe('third');
    expect((await fetch(playback.url, { headers: { range: 'bytes=999-' } })).status).toBe(416);
    // Joining onto an existing object never overwrites it.
    await expect(storage.join(parts, target, 'audio/webm')).rejects.toThrow();
  });

  it('reports parts that have not arrived and writes nothing; erased parts count as missing', async () => {
    const stored = await put(Buffer.from('stored'));
    const pending = { key: hex(), bytes: 4, sha256: sha(Buffer.from('late')) };
    const erased = await put(Buffer.from('erased'));
    await storage.erase(erased.key);
    const target = hex();
    expect(await storage.join([stored, pending, erased], target, 'audio/webm')).toEqual({
      ok: false,
      missing: [1, 2],
    });
    await expect(access(join(directory, target))).rejects.toThrow();
  });

  it('refuses a join request that differs from the one its ticket was signed for', async () => {
    const part = await put(Buffer.from('signed'));
    const tickets = new FileTickets(key);
    const target = hex();
    const ticket = tickets.sign({
      version: 2,
      action: 'join',
      key: target,
      expires: Date.now() + 60_000,
      digest: 'f'.repeat(64),
    });
    const response = await fetch(`${origin}/objects/${target}?ticket=${ticket}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mediaType: 'audio/webm', parts: [part] }),
    });
    expect(response.status).toBe(400);
  });
});
