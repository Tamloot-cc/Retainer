import { createHmac, timingSafeEqual } from 'node:crypto';
import { RECALL_REGIONS, type RecallRegion } from '@retainer/shared';
import { z } from 'zod';
import type { Config } from '../config.js';

const status = z.object({ code: z.string() });
export const recallUploadSchema = z.object({
  id: z.uuid(),
  status,
  recording_id: z.uuid().nullish(),
  upload_token: z.string().min(1).max(4096).optional(),
});
export const recallAllocationSchema = z.object({
  uploadId: z.uuid(),
  token: z.string().min(1).max(4096),
});
const artifact = z
  .object({
    status,
    data: z
      .object({
        download_url: z.string().nullish(),
        participants_download_url: z.string().nullish(),
        speaker_timeline_download_url: z.string().nullish(),
      })
      .nullish(),
  })
  .nullish();
const recordingSchema = z.object({
  id: z.uuid(),
  status,
  desktop_sdk_upload: z.object({ id: z.uuid() }).nullish(),
  media_shortcuts: z
    .object({
      audio_mixed: artifact,
      participant_events: artifact,
      meeting_metadata: artifact,
    })
    .nullish(),
  title: z.string().nullish(),
  meeting_title: z.string().nullish(),
  metadata: z.object({ title: z.string().nullish() }).nullish(),
});
export const recallRefSchema = z.object({ uploadId: z.uuid(), region: z.enum(RECALL_REGIONS) });

export type RecallRecording = z.infer<typeof recordingSchema>;

/** What the API needs to start a capture or recover its unused upload token. */
export type RecallUploadAccess = Pick<RecallClient, 'region' | 'create' | 'upload'>;

export class RecallClient {
  private readonly origin: string;

  constructor(
    readonly region: RecallRegion,
    private readonly apiKey: string,
    private readonly testOrigin?: string,
  ) {
    this.origin = testOrigin ?? `https://${region}.recall.ai`;
  }

  async create(recordingId: string) {
    const response = await this.request('sdk_upload/', 'POST', undefined, {
      metadata: { retainer_recording_id: recordingId },
      recording_config: {
        video_mixed_mp4: null,
        audio_mixed_mp3: {},
        retention: { type: 'timed', hours: 24 },
        realtime_endpoints: [
          {
            type: 'desktop_sdk_callback',
            events: [
              'participant_events.join',
              'participant_events.leave',
              'participant_events.update',
              'participant_events.speech_on',
              'participant_events.speech_off',
            ],
          },
        ],
      },
    });
    const upload = recallUploadSchema.parse(await recallJson(response));
    if (!upload.upload_token) throw new Error('Recall did not return an upload token');
    return { uploadId: upload.id, token: upload.upload_token };
  }

  async upload(id: string, signal?: AbortSignal) {
    const response = await this.request(`sdk_upload/${id}/`, 'GET', signal);
    if (response.status === 404) return null;
    const upload = recallUploadSchema.parse(await recallJson(response));
    if (upload.id !== id) throw new Error('Recall returned a different upload');
    return upload;
  }

  async recording(id: string, uploadId: string, signal?: AbortSignal) {
    const response = await this.request(`recording/${id}/`, 'GET', signal);
    if (response.status === 404) return null;
    const recording = recordingSchema.parse(await recallJson(response));
    if (
      recording.id !== id ||
      (recording.desktop_sdk_upload && recording.desktop_sdk_upload.id !== uploadId)
    )
      throw new Error('Recall returned a different recording');
    return recording;
  }

  async erase(id: string, signal: AbortSignal) {
    await this.request(`recording/${id}/`, 'DELETE', signal);
  }

  async media(address: string, signal: AbortSignal) {
    const url = new URL(address);
    const aws = /^(?:[^.]+\.)*s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(url.hostname);
    const allowed =
      url.origin === this.testOrigin ||
      (url.protocol === 'https:' && !url.port && (aws || url.origin === this.origin));
    if (!allowed || url.username || url.password)
      throw new Error('Recall returned an unexpected media host');
    const response = await fetch(url, { redirect: 'error', signal });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error('Recall media is temporarily unavailable');
    }
    return response;
  }

  private async request(path: string, method: string, signal?: AbortSignal, body?: object) {
    const timeout = AbortSignal.timeout(8_000);
    const response = await fetch(`${this.origin}/api/v1/${path}`, {
      method,
      headers: {
        authorization: `Token ${this.apiKey}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: 'error',
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    }).catch(() => {
      throw new Error('Recall API request failed');
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status !== 404 || method === 'POST')
        throw new Error(`Recall API returned ${response.status}`);
    }
    return response;
  }
}

export function recallFrom(
  config: Partial<
    Pick<
      Config,
      'RETAINER_RECALL_API_KEY' | 'RETAINER_RECALL_REGION' | 'RETAINER_RECALL_TEST_ORIGIN'
    >
  >,
) {
  return config.RETAINER_RECALL_API_KEY && config.RETAINER_RECALL_REGION
    ? new RecallClient(
        config.RETAINER_RECALL_REGION,
        config.RETAINER_RECALL_API_KEY,
        config.RETAINER_RECALL_TEST_ORIGIN,
      )
    : undefined;
}

/** JSON from the provider is bounded before parsing, including chunked bodies. */
export async function recallJson(response: Response, max = 2 * 1024 * 1024): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Recall returned no response body');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > max) throw new Error('Recall JSON exceeded its size limit');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function verifyRecallSignature(
  headers: Headers,
  raw: Buffer,
  secrets: readonly string[],
  now = Date.now(),
): boolean {
  const id = headers.get('svix-id') ?? headers.get('webhook-id');
  const ts = headers.get('svix-timestamp') ?? headers.get('webhook-timestamp');
  const signature = headers.get('svix-signature') ?? headers.get('webhook-signature');
  if (!id || !ts || !signature || !/^\d{1,12}$/.test(ts) || Math.abs(now / 1000 - Number(ts)) > 300)
    return false;
  const signatures = signature.split(/\s+/);
  return secrets.some((secret) => {
    const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
    if (!key.length) return false;
    const expected = createHmac('sha256', key).update(`${id}.${ts}.`).update(raw).digest();
    return signatures.some((candidate) => {
      if (!/^v1,[A-Za-z0-9+/]{43}=$/.test(candidate)) return false;
      const actual = Buffer.from(candidate.slice(3), 'base64');
      return timingSafeEqual(actual, expected);
    });
  });
}

const deliverySchema = z.object({
  event: z.enum(['sdk_upload.complete', 'sdk_upload.failed', 'sdk_upload.recording_ended']),
  data: z.object({ sdk_upload: z.object({ id: z.uuid() }) }),
});

export function recallDelivery(raw: Buffer): string | undefined {
  let body: unknown;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    return undefined;
  }
  return deliverySchema.safeParse(body).data?.data.sdk_upload.id;
}
