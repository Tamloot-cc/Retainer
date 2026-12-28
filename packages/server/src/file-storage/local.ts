import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { z } from 'zod';
import { AudioLength } from './audio-length.js';
import {
  disposition,
  type FileMetadata,
  type FileStorage,
  fileMetadataSchema,
  type JoinPart,
  type JoinResult,
  LONG_TRANSFER_SECONDS,
  objectKeySchema,
  type RecordingObject,
  recordingObjectSchema,
  type SignedTransfer,
  type StoredObject,
  sha256Schema,
} from './contract.js';

const storedMetadata = z.strictObject({ mediaType: z.string() });

async function readObjectMetadata(path: string) {
  return storedMetadata.parse(JSON.parse(await readFile(path, 'utf8')));
}

const ticketSchema = z.strictObject({
  version: z.literal(1),
  action: z.enum(['upload', 'download', 'head', 'erase']),
  key: objectKeySchema,
  expires: z.number().int().positive(),
  metadata: fileMetadataSchema.optional(),
});
type Ticket = z.infer<typeof ticketSchema>;
/**
 * Recording tickets (recording spec §5.6): they last up to an hour, carry
 * audio larger than a file, download inline with byte ranges, and join
 * parts. A file ticket can never pass for one, nor the other way round.
 */
const longTicketSchema = z.strictObject({
  version: z.literal(2),
  action: z.enum(['upload', 'download', 'join']),
  key: objectKeySchema,
  expires: z.number().int().positive(),
  object: recordingObjectSchema.optional(),
  /** The SHA-256 of a join request's body: the parts it may read. */
  digest: sha256Schema.optional(),
});
type LongTicket = z.infer<typeof longTicketSchema>;
const joinBodySchema = z.strictObject({
  mediaType: fileMetadataSchema.shape.mediaType,
  parts: z
    .array(
      z.strictObject({
        key: objectKeySchema,
        bytes: z.number().int().positive(),
        sha256: sha256Schema,
      }),
    )
    .min(1)
    .max(2000),
});
export class FileTickets {
  constructor(private readonly key: Uint8Array) {
    if (key.length < 32) throw new Error('file signing key requires at least 32 bytes');
  }
  sign(input: Ticket | LongTicket) {
    const ticket = input.version === 2 ? longTicketSchema.parse(input) : ticketSchema.parse(input),
      payload = Buffer.from(JSON.stringify(ticket)).toString('base64url');
    return `${payload}.${createHmac('sha256', this.key).update(payload).digest('base64url')}`;
  }
  private open(value: string): unknown {
    if (value.length > 4096) throw new Error('invalid file ticket');
    const [payload, signature, extra] = value.split('.');
    if (!payload || !signature || extra) throw new Error('invalid file ticket');
    const expected = createHmac('sha256', this.key).update(payload).digest(),
      received = Buffer.from(signature, 'base64url');
    if (received.length !== expected.length || !timingSafeEqual(received, expected))
      throw new Error('invalid file ticket');
    return JSON.parse(Buffer.from(payload, 'base64url').toString());
  }
  /** A ticket of either kind; the caller checks which it got. */
  verifyAny(value: string, action: string): Ticket | LongTicket {
    const opened = this.open(value) as { version?: unknown };
    if (opened?.version !== 2) return this.verify(value, action as Ticket['action']);
    const ticket = longTicketSchema.parse(opened);
    const remaining = ticket.expires - Date.now();
    if (ticket.action !== action || remaining <= 0 || remaining > LONG_TRANSFER_SECONDS * 1000)
      throw new Error('expired file ticket');
    if (ticket.action !== 'join' && !ticket.object) throw new Error('object metadata required');
    if (ticket.action === 'upload' && !ticket.object?.sha256)
      throw new Error('object hash required');
    if (ticket.action === 'join' && !ticket.digest) throw new Error('join digest required');
    return ticket;
  }
  verify(value: string, action: Ticket['action']): Ticket {
    const ticket = ticketSchema.parse(this.open(value));
    const remaining = ticket.expires - Date.now();
    if (
      ticket.action !== action ||
      remaining <= 0 ||
      remaining > (action === 'upload' ? 300000 : 60000)
    )
      throw new Error('expired file ticket');
    if (['upload', 'download'].includes(action) && !ticket.metadata)
      throw new Error('file metadata required');
    return ticket;
  }
}
export class LocalFileStorage implements FileStorage {
  private readonly origin: string;
  private readonly tickets: FileTickets;
  constructor(
    origin: string,
    key: Uint8Array,
    private readonly transport: typeof fetch = fetch,
    readonly id = 'local-v1',
    private readonly endpoints: { controlOrigin?: string; executionOrigin?: string } = {},
  ) {
    const url = new URL(origin);
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    )
      throw new Error('invalid file origin');
    for (const origin of Object.values(endpoints)) {
      const parsed = new URL(origin);
      if (
        !['http:', 'https:'].includes(parsed.protocol) ||
        parsed.username ||
        parsed.password ||
        parsed.pathname !== '/' ||
        parsed.search ||
        parsed.hash
      )
        throw new Error('invalid file endpoint');
    }
    this.origin = url.origin;
    this.tickets = new FileTickets(key);
  }
  private transfer(
    action: Ticket['action'],
    key: string,
    metadata?: FileMetadata,
    audience: 'public' | 'run' | 'control' = 'public',
  ): SignedTransfer {
    const expires = Date.now() + (action === 'upload' ? 300000 : 60000);
    const token = this.tickets.sign({
      version: 1,
      action,
      key,
      expires,
      ...(metadata ? { metadata } : {}),
    });
    return {
      url: `${['head', 'erase'].includes(action) || audience === 'control' ? (this.endpoints.controlOrigin ?? this.origin) : audience === 'run' ? (this.endpoints.executionOrigin ?? this.origin) : this.origin}/objects/${key}?ticket=${token}`,
      headers: metadata ? { 'content-type': metadata.mediaType } : {},
      expiresAt: new Date(expires).toISOString(),
    };
  }
  async upload(key: string, metadata: FileMetadata, audience: 'public' | 'run' = 'public') {
    return this.transfer('upload', key, fileMetadataSchema.parse(metadata), audience);
  }
  async download(
    key: string,
    metadata: FileMetadata,
    audience: 'public' | 'run' | 'control' = 'public',
  ) {
    return this.transfer('download', key, fileMetadataSchema.parse(metadata), audience);
  }
  async head(key: string): Promise<StoredObject | null> {
    const signed = this.transfer('head', key);
    const response = await this.transport(signed.url, {
      method: 'HEAD',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error('file storage unavailable');
    const bytes = Number(response.headers.get('content-length')),
      sha256 = response.headers.get('x-content-sha256'),
      mediaType = response.headers.get('content-type');
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      !sha256 ||
      !sha256Schema.safeParse(sha256).success ||
      !mediaType
    )
      throw new Error('invalid object metadata');
    return { bytes, sha256, mediaType };
  }
  private long(
    action: LongTicket['action'],
    key: string,
    seconds: number,
    extra: Pick<LongTicket, 'object' | 'digest'>,
  ) {
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > LONG_TRANSFER_SECONDS)
      throw new Error('invalid transfer lifetime');
    const expires = Date.now() + seconds * 1000;
    return {
      token: this.tickets.sign({
        version: 2,
        action,
        key: objectKeySchema.parse(key),
        expires,
        ...extra,
      }),
      expires,
    };
  }
  async uploadLong(
    key: string,
    object: RecordingObject & { sha256: string },
    seconds: number,
    audience: 'public' | 'control' = 'public',
  ) {
    const parsed = recordingObjectSchema.parse(object);
    const { token, expires } = this.long('upload', key, seconds, { object: parsed });
    const origin =
      audience === 'control' ? (this.endpoints.controlOrigin ?? this.origin) : this.origin;
    return {
      url: `${origin}/objects/${key}?ticket=${token}`,
      headers: { 'content-type': parsed.mediaType },
      expiresAt: new Date(expires).toISOString(),
    };
  }
  async downloadLong(
    key: string,
    object: RecordingObject,
    seconds: number,
    audience: 'public' | 'run' = 'public',
  ) {
    const parsed = recordingObjectSchema.parse(object);
    const { token, expires } = this.long('download', key, seconds, { object: parsed });
    const origin =
      audience === 'run' ? (this.endpoints.executionOrigin ?? this.origin) : this.origin;
    return {
      url: `${origin}/objects/${key}?ticket=${token}`,
      headers: {},
      expiresAt: new Date(expires).toISOString(),
    };
  }
  async join(parts: readonly JoinPart[], target: string, mediaType: string, signal?: AbortSignal) {
    const body = JSON.stringify(joinBodySchema.parse({ mediaType, parts }));
    const digest = createHash('sha256').update(body).digest('hex');
    const { token } = this.long('join', target, 300, { digest });
    const response = await this.transport(
      `${this.endpoints.controlOrigin ?? this.origin}/objects/${target}?ticket=${token}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        redirect: 'error',
        signal: AbortSignal.any([AbortSignal.timeout(600000), ...(signal ? [signal] : [])]),
      },
    );
    if (response.status === 409) {
      const answer = z
        .strictObject({ missing: z.array(z.number().int().min(0)) })
        .safeParse(await response.json().catch(() => null));
      if (answer.success) return { ok: false, missing: answer.data.missing } satisfies JoinResult;
    }
    if (!response.ok) throw new Error('file join unavailable');
    const result = z
      .strictObject({
        bytes: z.number().int().positive(),
        sha256: sha256Schema,
        durationMs: z.number().int().positive().nullable(),
      })
      .parse(await response.json());
    return { ok: true, ...result } satisfies JoinResult;
  }
  async erase(key: string, signal?: AbortSignal) {
    const signed = this.transfer('erase', key);
    const response = await this.transport(signed.url, {
      method: 'DELETE',
      redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(10000), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) throw new Error('file erasure unavailable');
  }
}

/** Dedicated byte service: no database credentials or CRM tokens. Its volume is never mounted in a runner. */
export function createFileServer(options: {
  directory: string;
  key: Uint8Array;
  allowedOrigins?: readonly string[];
}) {
  const tickets = new FileTickets(options.key),
    origins = options.allowedOrigins ?? [];
  const ready = mkdir(options.directory, { recursive: true, mode: 0o700 });
  void ready.catch(() => {});
  // An upload publishes its bytes and then their sidecar; an erasure between
  // the two would leave the sidecar behind. Both run under the key's lock,
  // so an erasure sees both or neither. One process serves the volume.
  const busy = new Map<string, Promise<unknown>>();
  const underKey = <T>(key: string, step: () => Promise<T>): Promise<T> => {
    const run = (busy.get(key) ?? Promise.resolve()).then(step, step);
    const settled = run.catch(() => {});
    busy.set(key, settled);
    void settled.then(() => {
      if (busy.get(key) === settled) busy.delete(key);
    });
    return run;
  };
  const server = createServer(async (req, res) => {
    const origin = req.headers.origin;
    if (origin && origins.includes(origin)) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'Origin');
      res.setHeader('access-control-allow-methods', 'PUT, GET, HEAD');
      res.setHeader('access-control-allow-headers', 'content-type, range');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(origin && origins.includes(origin) ? 204 : 403);
      res.end();
      return;
    }
    if (req.method === 'GET' && req.url === '/health') {
      let probe: string | undefined;
      try {
        await ready;
        probe = join(options.directory, `.health.${randomUUID()}`);
        const handle = await open(probe, 'wx', 0o600);
        await handle.close();
        res.end('{"status":"ok"}');
      } catch {
        res.writeHead(503);
        res.end('{"status":"unavailable"}');
      } finally {
        if (probe) await unlink(probe).catch(() => {});
      }
      return;
    }
    let temporary: string | undefined;
    try {
      await ready;
      const url = new URL(req.url ?? '', 'http://files'),
        key = objectKeySchema.parse(url.pathname.slice('/objects/'.length));
      if (!url.pathname.startsWith('/objects/')) throw new Error('invalid object');
      const action =
        req.method === 'PUT'
          ? 'upload'
          : req.method === 'GET'
            ? 'download'
            : req.method === 'HEAD'
              ? 'head'
              : req.method === 'DELETE'
                ? 'erase'
                : req.method === 'POST'
                  ? 'join'
                  : null;
      if (!action) throw new Error('invalid method');
      const ticket = tickets.verifyAny(url.searchParams.get('ticket') ?? '', action);
      if (ticket.key !== key) throw new Error('wrong object');
      const path = join(options.directory, key);
      res.setHeader('cache-control', 'no-store');
      res.setHeader('x-content-type-options', 'nosniff');
      if (action === 'erase') {
        // Atomic replacement unlinks any open old inode. Retained zero-byte marker blocks late uploads.
        await underKey(key, async () => {
          temporary = join(options.directory, `${key}.${randomUUID()}.pending`);
          const marker = await open(temporary, 'wx', 0o600);
          await marker.close();
          await rename(temporary, path);
          temporary = undefined;
          for (const name of await readdir(options.directory))
            if (name.startsWith(`${key}.`) && name.endsWith('.pending'))
              await unlink(join(options.directory, name)).catch(() => {});
          await unlink(`${path}.metadata`).catch(() => {});
        });
        res.writeHead(204);
        res.end();
        return;
      }
      /** Publishes finished bytes under the key: never over an object or its erasure marker. */
      const publish = (
        bytesAt: string,
        object: { mediaType: string; bytes: number; sha256: string },
      ) =>
        underKey(key, async () => {
          const metadataPath = `${path}.metadata`;
          try {
            await link(bytesAt, path);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            // An older process may have died between linking bytes and
            // publishing metadata. Only this exact payload can repair it.
            const metadata = await readObjectMetadata(metadataPath).catch((cause: unknown) => {
              if (
                (cause as NodeJS.ErrnoException).code === 'ENOENT' ||
                cause instanceof SyntaxError ||
                cause instanceof z.ZodError
              )
                return null;
              throw cause;
            });
            if (metadata) throw error;
            const existing = await open(path, 'r');
            try {
              const info = await existing.stat();
              if (!info.isFile() || info.size === 0 || info.size !== object.bytes) throw error;
              const digest = createHash('sha256');
              for await (const chunk of existing.createReadStream({ autoClose: false }))
                digest.update(chunk);
              if (digest.digest('hex') !== object.sha256) throw error;
            } finally {
              await existing.close();
            }
          }
          const sidecar = join(options.directory, `${key}.${randomUUID()}.pending`);
          try {
            await writeFile(sidecar, JSON.stringify({ mediaType: object.mediaType }), {
              flag: 'wx',
              mode: 0o600,
            });
            await rename(sidecar, metadataPath);
          } finally {
            await unlink(sidecar).catch(() => {});
          }
        });
      if (action === 'join') {
        if (ticket.version !== 2 || !ticket.digest)
          throw new Error('join needs a recording ticket');
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 1024 * 1024) throw new Error('oversized join request');
          chunks.push(chunk);
        }
        const raw = Buffer.concat(chunks);
        if (createHash('sha256').update(raw).digest('hex') !== ticket.digest)
          throw new Error('join request does not match its ticket');
        const body = joinBodySchema.parse(JSON.parse(raw.toString('utf8')));
        // Every part first: a join that waits for a missing part writes nothing.
        const missing: number[] = [];
        for (const [index, part] of body.parts.entries()) {
          // Only an absent object (or an erasure barrier) is missing; any other
          // file system error fails the join, which the worker tries again.
          const info = await stat(join(options.directory, part.key)).catch((error: unknown) => {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw error;
          });
          if (!info?.isFile() || info.size === 0) missing.push(index);
          else if (info.size !== part.bytes) throw new Error('stored part has the wrong size');
        }
        if (missing.length) {
          res.writeHead(409, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ missing }));
          return;
        }
        temporary = join(options.directory, `${key}.${randomUUID()}.pending`);
        const output = await open(temporary, 'wx', 0o600);
        const whole = createHash('sha256');
        const length = new AudioLength(body.mediaType, body.parts);
        let bytes = 0;
        try {
          for (const part of body.parts) {
            const input = await open(join(options.directory, part.key), 'r');
            try {
              const digest = createHash('sha256');
              let partBytes = 0;
              for await (const chunk of input.createReadStream({ autoClose: false, start: 0 })) {
                digest.update(chunk);
                whole.update(chunk);
                await length.write(chunk);
                partBytes += chunk.length;
                let offset = 0;
                while (offset < chunk.length) {
                  const { bytesWritten } = await output.write(chunk, offset, chunk.length - offset);
                  if (!bytesWritten) throw new Error('object write failed');
                  offset += bytesWritten;
                }
              }
              if (partBytes !== part.bytes || digest.digest('hex') !== part.sha256)
                throw new Error('stored part does not match its hash');
              bytes += partBytes;
            } finally {
              await input.close();
            }
          }
          await output.sync();
        } finally {
          await output.close();
        }
        const durationMs = await length.end();
        const sha256 = whole.digest('hex');
        await publish(temporary, { mediaType: body.mediaType, bytes, sha256 });
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ bytes, sha256, durationMs }));
        return;
      }
      if (action === 'upload') {
        const expected =
          ticket.version === 2
            ? ticket.object
            : ticket.metadata && {
                mediaType: ticket.metadata.mediaType,
                bytes: ticket.metadata.bytes,
                sha256: ticket.metadata.sha256,
              };
        if (!expected?.sha256 || req.headers['content-type'] !== expected.mediaType)
          throw new Error('wrong media type');
        const declared = req.headers['content-length'];
        if (declared && Number(declared) !== expected.bytes) throw new Error('wrong length');
        temporary = join(options.directory, `${key}.${randomUUID()}.pending`);
        const handle = await open(temporary, 'wx', 0o600);
        let bytes = 0;
        const digest = createHash('sha256');
        try {
          for await (const chunk of req) {
            bytes += chunk.length;
            if (bytes > expected.bytes) throw new Error('oversized object');
            digest.update(chunk);
            let offset = 0;
            while (offset < chunk.length) {
              const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
              if (!bytesWritten) throw new Error('object write failed');
              offset += bytesWritten;
            }
          }
          if (bytes !== expected.bytes || digest.digest('hex') !== expected.sha256)
            throw new Error('wrong checksum');
          await handle.sync();
        } finally {
          await handle.close();
        }
        // Hard-link is exclusive; neither another upload nor erasure can be overwritten.
        await publish(temporary, { ...expected, sha256: expected.sha256 });
        res.writeHead(201);
        res.end();
        return;
      }
      const file = await open(path, 'r');
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size === 0) {
          res.writeHead(404);
          res.end();
          return;
        }
        const { mediaType } = await readObjectMetadata(`${path}.metadata`);
        if (ticket.version === 2) {
          // Recording audio plays inline and seeks with byte ranges; it is
          // never hashed per request, since a range of a long file must be quick.
          res.setHeader('content-type', mediaType);
          res.setHeader('content-disposition', 'inline');
          res.setHeader('accept-ranges', 'bytes');
          const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
          let start = 0,
            end = info.size - 1;
          if (range && (range[1] || range[2])) {
            if (range[1]) {
              start = Number(range[1]);
              if (range[2]) end = Math.min(Number(range[2]), info.size - 1);
            } else start = Math.max(0, info.size - Number(range[2]));
            if (start > end || start >= info.size) {
              res.writeHead(416, { 'content-range': `bytes */${info.size}` });
              res.end();
              return;
            }
            res.writeHead(206, {
              'content-range': `bytes ${start}-${end}/${info.size}`,
              'content-length': end - start + 1,
            });
          } else res.writeHead(200, { 'content-length': info.size });
          await new Promise<void>((resolve, reject) => {
            const stream = file.createReadStream({ autoClose: false, start, end });
            stream.on('error', reject);
            res.on('finish', resolve);
            res.on('close', () => {
              stream.destroy();
              resolve();
            });
            stream.pipe(res);
          });
          return;
        }
        const hash = createHash('sha256');
        for await (const chunk of file.createReadStream({ autoClose: false, start: 0 }))
          hash.update(chunk);
        res.setHeader('content-length', info.size);
        res.setHeader('content-type', mediaType);
        res.setHeader('x-content-sha256', hash.digest('hex'));
        if (action === 'head') {
          res.writeHead(200);
          res.end();
          return;
        }
        res.setHeader('content-disposition', disposition(ticket.metadata?.name ?? 'download'));
        await new Promise<void>((resolve, reject) => {
          const stream = file.createReadStream({ autoClose: false, start: 0 });
          stream.on('error', reject);
          res.on('finish', resolve);
          res.on('close', () => {
            stream.destroy();
            resolve();
          });
          stream.pipe(res);
        });
      } finally {
        await file.close();
      }
    } catch (error) {
      if (!res.headersSent)
        res.writeHead(
          (error as NodeJS.ErrnoException).code === 'ENOENT'
            ? 404
            : (error as NodeJS.ErrnoException).code === 'EEXIST'
              ? 409
              : 400,
        );
      res.end();
    } finally {
      if (temporary) await unlink(temporary).catch(() => {});
    }
  });
  // A recording part may be 8 MiB from a phone on a slow network (recording
  // spec §5.6): a request may take as long as its address lasts. A file's
  // upload address still lasts only 5 minutes, checked when it starts.
  server.requestTimeout = LONG_TRANSFER_SECONDS * 1000;
  server.headersTimeout = 10000;
  server.maxConnections = 128;
  return server;
}
