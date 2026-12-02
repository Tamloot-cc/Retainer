import { createHash } from 'node:crypto';
import { S3Client } from '@aws-sdk/client-s3';
import { describe, expect, it } from 'vitest';
import { S3FileStorage } from './s3.js';

const storage = new S3FileStorage(
  new S3Client({
    region: 'us-east-1',
    endpoint: 'https://s3.example.test',
    forcePathStyle: true,
    credentials: { accessKeyId: 'fixture-access', secretAccessKey: 'fixture-secret' },
  }),
  'private-fixture',
);
const metadata = {
  name: 'transcript.html',
  mediaType: 'text/html',
  bytes: 3,
  sha256: createHash('sha256').update('abc').digest('hex'),
};
describe('private S3 signed transfer policy without live bucket access', () => {
  it('signs immutable checksum/size uploads for five minutes and attachment-only downloads for sixty seconds', async () => {
    const upload = await storage.upload('a'.repeat(64), metadata),
      url = new URL(upload.url);
    expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(url.searchParams.get('X-Amz-SignedHeaders')?.split(';')).toEqual(
      expect.arrayContaining([
        'content-length',
        'content-type',
        'if-none-match',
        'x-amz-checksum-sha256',
        'x-amz-server-side-encryption',
      ]),
    );
    expect(upload.headers).toMatchObject({
      'if-none-match': '*',
      'content-length': '3',
      'x-amz-checksum-sha256': Buffer.from(metadata.sha256, 'hex').toString('base64'),
    });
    const download = new URL((await storage.download('a'.repeat(64), metadata)).url);
    expect(download.searchParams.get('X-Amz-Expires')).toBe('60');
    expect(download.searchParams.get('response-content-disposition')).toMatch(/^attachment;/);
    expect(download.searchParams.get('response-content-type')).toBe('application/octet-stream');
  });
});

describe('recording audio addresses (recording spec §5.6)', () => {
  it('signs part uploads and inline playback for an hour, and nothing longer', async () => {
    const upload = new URL(
      (
        await storage.uploadLong(
          'b'.repeat(64),
          { mediaType: 'audio/mp4', sha256: metadata.sha256, bytes: 3 },
          3600,
        )
      ).url,
    );
    expect(upload.searchParams.get('X-Amz-Expires')).toBe('3600');
    expect(upload.searchParams.get('X-Amz-SignedHeaders')?.split(';')).toEqual(
      expect.arrayContaining([
        'content-length',
        'content-type',
        'if-none-match',
        'x-amz-checksum-sha256',
      ]),
    );
    const playback = new URL(
      (
        await storage.downloadLong(
          'b'.repeat(64),
          { mediaType: 'audio/mp4', bytes: 400_000_000 },
          3600,
        )
      ).url,
    );
    expect(playback.searchParams.get('X-Amz-Expires')).toBe('3600');
    expect(playback.searchParams.get('response-content-disposition')).toBe('inline');
    expect(playback.searchParams.get('response-content-type')).toBe('audio/mp4');
    await expect(
      storage.downloadLong('b'.repeat(64), { mediaType: 'audio/mp4', bytes: 3 }, 3601),
    ).rejects.toThrow('lifetime');
  });
});

describe('joining recording parts on S3 (recording spec §5.2)', () => {
  /** A bucket in memory that answers the commands the join sends. */
  function fakeBucket(objects: Map<string, Buffer>) {
    const sent: { name: string; input: Record<string, unknown> }[] = [];
    const uploads = new Map<string, Buffer[]>();
    const client = {
      async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
        const name = command.constructor.name,
          input = command.input;
        sent.push({ name, input });
        const key = input.Key as string;
        if (name === 'HeadObjectCommand') {
          const body = objects.get(key);
          if (!body)
            throw Object.assign(new Error('NotFound'), { $metadata: { httpStatusCode: 404 } });
          return { ContentLength: body.length };
        }
        if (name === 'GetObjectCommand')
          return { Body: { transformToByteArray: async () => objects.get(key) } };
        if (name === 'CreateMultipartUploadCommand') {
          uploads.set('u1', []);
          return { UploadId: 'u1' };
        }
        if (name === 'UploadPartCommand') {
          uploads.get('u1')?.push(input.Body as Buffer);
          return { ETag: `"${input.PartNumber}"` };
        }
        if (name === 'CompleteMultipartUploadCommand') {
          objects.set(key, Buffer.concat(uploads.get('u1') ?? []));
          return {};
        }
        if (name === 'AbortMultipartUploadCommand') return {};
        throw new Error(`unexpected ${name}`);
      },
    };
    return { client, sent };
  }
  const sha = (value: Buffer) => createHash('sha256').update(value).digest('hex');
  const MiB = 1024 * 1024;

  it('streams parts into one multipart upload of at least 5 MiB a part, never overwriting', async () => {
    const values = [Buffer.alloc(3 * MiB, 1), Buffer.alloc(3 * MiB, 2), Buffer.alloc(1 * MiB, 3)];
    const objects = new Map(values.map((v, i) => [String(i).repeat(64), v]));
    const { client, sent } = fakeBucket(objects);
    const s3 = new S3FileStorage(client as never, 'private-fixture');
    const parts = values.map((v, i) => ({
      key: String(i).repeat(64),
      bytes: v.length,
      sha256: sha(v),
    }));
    const whole = Buffer.concat(values);
    expect(await s3.join(parts, 'f'.repeat(64), 'audio/webm')).toEqual({
      ok: true,
      bytes: whole.length,
      // Not audio: nothing to measure.
      durationMs: null,
      sha256: sha(whole),
    });
    const uploaded = sent.filter((c) => c.name === 'UploadPartCommand');
    expect(uploaded.map((c) => (c.input.Body as Buffer).length)).toEqual([6 * MiB, 1 * MiB]);
    expect(sent.find((c) => c.name === 'CompleteMultipartUploadCommand')?.input.IfNoneMatch).toBe(
      '*',
    );
    expect(objects.get('f'.repeat(64))).toEqual(whole);
  });

  it('reports missing parts without starting an upload, and aborts on a wrong hash', async () => {
    const value = Buffer.from('stored');
    const { client, sent } = fakeBucket(new Map([['0'.repeat(64), value]]));
    const s3 = new S3FileStorage(client as never, 'private-fixture');
    const stored = { key: '0'.repeat(64), bytes: value.length, sha256: sha(value) };
    expect(
      await s3.join(
        [stored, { key: '1'.repeat(64), bytes: 4, sha256: sha(Buffer.from('late')) }],
        'f'.repeat(64),
        'audio/webm',
      ),
    ).toEqual({ ok: false, missing: [1] });
    expect(sent.some((c) => c.name === 'CreateMultipartUploadCommand')).toBe(false);
    await expect(
      s3.join([{ ...stored, sha256: 'e'.repeat(64) }], 'f'.repeat(64), 'audio/webm'),
    ).rejects.toThrow('hash');
    expect(sent.at(-1)?.name).toBe('AbortMultipartUploadCommand');
  });
});
