import { z } from 'zod';

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
const SHA256 = /^[a-f0-9]{64}$/;

export const fileMetadataSchema = z.strictObject({
  name: z
    .string()
    .min(1)
    .max(200)
    .refine(
      (value) =>
        ![...value].some(
          (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 || c === '/' || c === '\\',
        ),
      'invalid filename',
    ),
  mediaType: z
    .string()
    .regex(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/)
    .max(150),
  bytes: z.number().int().min(1).max(MAX_FILE_BYTES),
  sha256: z.string().regex(SHA256),
});
export type FileMetadata = z.infer<typeof fileMetadataSchema>;
export const objectKeySchema = z.string().regex(SHA256);
/** A hex SHA-256: file contents, object keys and join digests. */
export const sha256Schema = objectKeySchema;
export type SignedTransfer = { url: string; headers: Record<string, string>; expiresAt: string };
export type StoredObject = { bytes: number; sha256: string; mediaType: string; version?: string };
/**
 * Recordings only (docs/specs/recording.md §5.6): addresses that last up to
 * an hour, for audio that is larger than a file may be. Files keep their
 * limits: 5 minutes to upload, 60 seconds to download, 25 MiB.
 */
export const LONG_TRANSFER_SECONDS = 3600;
export const MAX_RECORDING_OBJECT_BYTES = 1024 * 1024 * 1024;
export const recordingObjectSchema = z.strictObject({
  mediaType: fileMetadataSchema.shape.mediaType,
  bytes: z.number().int().min(1).max(MAX_RECORDING_OBJECT_BYTES),
  sha256: z.string().regex(SHA256).optional(),
});
export type RecordingObject = z.infer<typeof recordingObjectSchema>;
/** A part to join: its key, and the size and hash it must have. */
export type JoinPart = { key: string; bytes: number; sha256: string };
/**
 * What a join did: the whole object's size and hash, or which parts (by
 * their position in the list) are not stored yet. A stored part with the
 * wrong size or hash throws: it cannot arrive later.
 */
export type JoinResult =
  /** `durationMs`: the joined audio's length, measured from its bytes, if a recording can have it. */
  | { ok: true; bytes: number; sha256: string; durationMs: number | null }
  | { ok: false; missing: number[] };
export interface FileStorage {
  readonly id: string;
  upload(key: string, metadata: FileMetadata, audience?: 'public' | 'run'): Promise<SignedTransfer>;
  head(key: string): Promise<StoredObject | null>;
  download(
    key: string,
    metadata: FileMetadata,
    audience?: 'public' | 'run' | 'control',
  ): Promise<SignedTransfer>;
  /** Remove all content/versions; a zero-byte tombstone prevents delayed signed uploads from recreating it. */
  erase(key: string, signal?: AbortSignal): Promise<void>;
  /** An upload address for one recording part that lasts `seconds` (at most an hour). Never overwrites. */
  uploadLong(
    key: string,
    object: RecordingObject & { sha256: string },
    seconds: number,
    audience?: 'public' | 'control',
  ): Promise<SignedTransfer>;
  /**
   * A download address for recording audio that lasts `seconds` (at most an
   * hour), served inline with its media type and answering byte ranges, so
   * it plays and seeks. `run` is the address a self-hosted job reads itself.
   */
  downloadLong(
    key: string,
    object: RecordingObject,
    seconds: number,
    audience?: 'public' | 'run',
  ): Promise<SignedTransfer>;
  /** Concatenates the parts, in order, into one new object at `target`, with no transcoding (§5.2). */
  join(
    parts: readonly JoinPart[],
    target: string,
    mediaType: string,
    signal?: AbortSignal,
  ): Promise<JoinResult>;
}
export const disposition = (name: string) =>
  `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(name).replaceAll("'", '%27')}`;
