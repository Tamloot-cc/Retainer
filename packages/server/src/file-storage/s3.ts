import { createHash } from 'node:crypto';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  PutObjectCommand,
  type S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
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
} from './contract.js';

/** S3 needs every multipart part but the last to be at least 5 MiB. */
const MULTIPART_MIN = 5 * 1024 * 1024;
const lifetime = (seconds: number) => {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > LONG_TRANSFER_SECONDS)
    throw new Error('invalid transfer lifetime');
  return seconds;
};
const status = (error: unknown) =>
  (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;

/** Private, immutable S3 objects. Execution roles receive signed transfers, never bucket credentials. */
export class S3FileStorage implements FileStorage {
  get id() {
    return `aws-s3:${this.bucket}`;
  }
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
  ) {
    if (!bucket) throw new Error('file bucket required');
  }
  async upload(key: string, raw: FileMetadata) {
    objectKeySchema.parse(key);
    const metadata = fileMetadataSchema.parse(raw);
    const checksum = Buffer.from(metadata.sha256, 'hex').toString('base64');
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ContentLength: metadata.bytes,
      ContentType: metadata.mediaType,
      ChecksumSHA256: checksum,
      IfNoneMatch: '*',
      ServerSideEncryption: 'AES256',
    });
    const url = await getSignedUrl(this.client, command, {
      expiresIn: 300,
      signableHeaders: new Set(['content-type', 'content-length', 'if-none-match']),
      unhoistableHeaders: new Set(['x-amz-checksum-sha256', 'x-amz-server-side-encryption']),
    });
    return {
      url,
      headers: {
        'content-type': metadata.mediaType,
        'content-length': String(metadata.bytes),
        'x-amz-checksum-sha256': checksum,
        'if-none-match': '*',
        'x-amz-server-side-encryption': 'AES256',
      },
      expiresAt: new Date(Date.now() + 300000).toISOString(),
    };
  }
  async head(key: string) {
    objectKeySchema.parse(key);
    try {
      const result = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key, ChecksumMode: 'ENABLED' }),
      );
      if (result.ContentLength === 0) return null;
      if (result.ContentLength === undefined || !result.ChecksumSHA256 || !result.ContentType)
        throw new Error('object verification metadata missing');
      return {
        bytes: result.ContentLength,
        sha256: Buffer.from(result.ChecksumSHA256, 'base64').toString('hex'),
        mediaType: result.ContentType,
        ...(result.VersionId ? { version: result.VersionId } : {}),
      };
    } catch (error) {
      if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404)
        return null;
      throw new Error('file object verification unavailable');
    }
  }
  async download(key: string, metadata: FileMetadata) {
    objectKeySchema.parse(key);
    const url = await getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ResponseContentDisposition: disposition(metadata.name),
        ResponseContentType: 'application/octet-stream',
        ResponseCacheControl: 'no-store',
      }),
      { expiresIn: 60 },
    );
    return { url, headers: {}, expiresAt: new Date(Date.now() + 60000).toISOString() };
  }
  async erase(key: string, signal?: AbortSignal) {
    objectKeySchema.parse(key);
    const transport = signal ? { abortSignal: signal } : {};
    // Retain empty barriers from every claimant; reclaimed workers cannot remove each other's protection.
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: new Uint8Array(),
        ContentType: 'application/octet-stream',
        ServerSideEncryption: 'AES256',
      }),
      transport,
    );
    const deadline = Date.now() + 240000;
    for (;;) {
      if (Date.now() > deadline) throw new Error('file erasure deadline exceeded');
      const versions: { Key: string; VersionId: string }[] = [];
      let keyMarker: string | undefined, versionMarker: string | undefined;
      do {
        if (Date.now() > deadline) throw new Error('file erasure deadline exceeded');
        const page = await this.client.send(
          new ListObjectVersionsCommand({
            Bucket: this.bucket,
            Prefix: key,
            ...(keyMarker ? { KeyMarker: keyMarker } : {}),
            ...(versionMarker ? { VersionIdMarker: versionMarker } : {}),
          }),
          transport,
        );
        for (const version of page.Versions ?? []) {
          if (version.Key !== key) continue;
          if (!version.VersionId || version.Size === undefined)
            throw new Error('retained file version cannot be verified');
          if (version.Size > 0) versions.push({ Key: key, VersionId: version.VersionId });
        }
        for (const marker of page.DeleteMarkers ?? []) {
          if (marker.Key !== key) continue;
          if (!marker.VersionId) throw new Error('file deletion marker cannot be verified');
          versions.push({ Key: key, VersionId: marker.VersionId });
        }
        keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
        versionMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
      } while (keyMarker && versions.length < 1000);
      if (!versions.length) return;
      const deleted = await this.client.send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: { Quiet: true, Objects: versions.slice(0, 1000) },
        }),
        transport,
      );
      if (deleted.Errors?.length) throw new Error('retained file versions could not be erased');
      // Restart enumeration after removal; a deleted pagination marker must never skip older content.
    }
  }
  async uploadLong(key: string, raw: RecordingObject & { sha256: string }, seconds: number) {
    objectKeySchema.parse(key);
    const object = recordingObjectSchema.parse(raw);
    const checksum = Buffer.from(raw.sha256, 'hex').toString('base64');
    const url = await getSignedUrl(
      this.client,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ContentLength: object.bytes,
        ContentType: object.mediaType,
        ChecksumSHA256: checksum,
        IfNoneMatch: '*',
        ServerSideEncryption: 'AES256',
      }),
      {
        expiresIn: lifetime(seconds),
        signableHeaders: new Set(['content-type', 'content-length', 'if-none-match']),
        unhoistableHeaders: new Set(['x-amz-checksum-sha256', 'x-amz-server-side-encryption']),
      },
    );
    return {
      url,
      headers: {
        'content-type': object.mediaType,
        'content-length': String(object.bytes),
        'x-amz-checksum-sha256': checksum,
        'if-none-match': '*',
        'x-amz-server-side-encryption': 'AES256',
      },
      expiresAt: new Date(Date.now() + seconds * 1000).toISOString(),
    };
  }
  async downloadLong(key: string, raw: RecordingObject, seconds: number) {
    objectKeySchema.parse(key);
    const object = recordingObjectSchema.parse(raw);
    // S3 answers byte ranges itself; inline with the audio's type, it plays.
    const url = await getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ResponseContentDisposition: 'inline',
        ResponseContentType: object.mediaType,
        ResponseCacheControl: 'no-store',
      }),
      { expiresIn: lifetime(seconds) },
    );
    return { url, headers: {}, expiresAt: new Date(Date.now() + seconds * 1000).toISOString() };
  }
  async join(parts: readonly JoinPart[], target: string, mediaType: string, signal?: AbortSignal) {
    objectKeySchema.parse(target);
    const transport = signal ? { abortSignal: signal } : {};
    // Every part first: a join that waits for a missing part writes nothing.
    const missing: number[] = [];
    for (const [index, part] of parts.entries()) {
      objectKeySchema.parse(part.key);
      try {
        const head = await this.client.send(
          new HeadObjectCommand({ Bucket: this.bucket, Key: part.key }),
          transport,
        );
        if (!head.ContentLength) missing.push(index);
        else if (head.ContentLength !== part.bytes)
          throw new Error('stored part has the wrong size');
      } catch (error) {
        if (status(error) === 404) missing.push(index);
        else throw error;
      }
    }
    if (missing.length) return { ok: false, missing } satisfies JoinResult;
    const upload = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: target,
        ContentType: mediaType,
        ServerSideEncryption: 'AES256',
      }),
      transport,
    );
    const uploadId = upload.UploadId;
    if (!uploadId) throw new Error('multipart upload has no ID');
    try {
      const whole = createHash('sha256');
      const length = new AudioLength(
        mediaType,
        parts.reduce((sum, part) => sum + part.bytes, 0),
      );
      const done: { ETag: string; PartNumber: number }[] = [];
      let buffered: Buffer[] = [],
        size = 0,
        total = 0;
      const flush = async () => {
        const body = Buffer.concat(buffered);
        buffered = [];
        size = 0;
        const number = done.length + 1;
        const sent = await this.client.send(
          new UploadPartCommand({
            Bucket: this.bucket,
            Key: target,
            UploadId: uploadId,
            PartNumber: number,
            Body: body,
            ContentLength: body.length,
          }),
          transport,
        );
        if (!sent.ETag) throw new Error('uploaded part has no ETag');
        done.push({ ETag: sent.ETag, PartNumber: number });
      };
      for (const part of parts) {
        const object = await this.client.send(
          new GetObjectCommand({ Bucket: this.bucket, Key: part.key }),
          transport,
        );
        const bytes = Buffer.from((await object.Body?.transformToByteArray()) ?? new Uint8Array());
        if (
          bytes.length !== part.bytes ||
          createHash('sha256').update(bytes).digest('hex') !== part.sha256
        )
          throw new Error('stored part does not match its hash');
        whole.update(bytes);
        await length.write(bytes);
        total += bytes.length;
        buffered.push(bytes);
        size += bytes.length;
        if (size >= MULTIPART_MIN) await flush();
      }
      if (size > 0 || done.length === 0) await flush();
      await this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket,
          Key: target,
          UploadId: uploadId,
          IfNoneMatch: '*',
          MultipartUpload: { Parts: done },
        }),
        transport,
      );
      return {
        ok: true,
        bytes: total,
        sha256: whole.digest('hex'),
        durationMs: await length.end(),
      } satisfies JoinResult;
    } catch (error) {
      await this.client
        .send(
          new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: target, UploadId: uploadId }),
        )
        .catch(() => {});
      throw error;
    }
  }
}
