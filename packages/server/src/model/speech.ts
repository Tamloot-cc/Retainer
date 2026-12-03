import type { RecordingTurn } from '@retainer/shared';
import { z } from 'zod';
import { bearerToken } from '../auth/middleware.js';
import {
  SPEECH_PATH,
  type SpeechResult,
  type SpeechStartResult,
  speechIdSchema,
  speechStartSchema,
  speechTarget,
} from '../extension-runtime/speech.js';
import type { RunTokens, SpeechClaims } from '../extension-runtime/tokens.js';

/**
 * The speech route (recording spec §6.2): start, fetch, delete, against
 * ElevenLabs Scribe. It runs where the model key does, holds the speech key,
 * and answers only a speech token. Another provider is one more version of
 * these three calls.
 */

export type SpeechOptions = {
  tokens: Pick<RunTokens, 'verifySpeech'>;
  apiKey: string | undefined;
  /** ElevenLabs' origin, or a fake one in tests. */
  upstream: string;
  /** The account's webhook to deliver to (`RETAINER_SPEECH_WEBHOOK_ID`). */
  webhookId?: string | undefined;
  /** `bytes`: fetch the audio and send it, for storage the provider cannot reach (§5.6). */
  send?: 'address' | 'bytes';
  fetch?: typeof fetch;
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
const error = (status: number, code: string, message: string) =>
  json({ error: { code, message } }, status);

/** ElevenLabs' word: text, timing in seconds, and a speaker on spoken words. */
const wordSchema = z.object({
  text: z.string(),
  start: z.number().nullable().optional(),
  type: z.string().optional(),
  speaker_id: z.string().nullable().optional(),
});
const transcriptSchema = z.object({
  words: z.array(wordSchema).default([]),
  language_code: z.string().nullable().optional(),
  speaker_names: z.record(z.string(), z.string()).nullable().optional(),
  audio_duration_secs: z.number().nullable().optional(),
  transcripts: z
    .array(
      z.object({
        channel_index: z.number().int().nonnegative(),
        words: z.array(wordSchema),
        language_code: z.string().nullable().optional(),
      }),
    )
    .optional(),
});

/**
 * Turns from the provider's words (§6.2): consecutive words with one
 * speaker make a turn, starting at its first word. The subtitle formats are
 * not used: with `infer_speaker_names` on, they label lines with the
 * guessed names, and the guess must not reach the turns (§8.2).
 */
export function turnsFromWords(words: z.infer<typeof wordSchema>[]): RecordingTurn[] {
  const turns: RecordingTurn[] = [];
  let current: RecordingTurn | null = null;
  let speaker = 'speaker_0';
  for (const word of words) {
    if (word.type === 'audio_event') continue;
    if (word.type === 'spacing') {
      if (current) current.text += word.text;
      continue;
    }
    speaker = word.speaker_id ?? speaker;
    if (!current || current.speaker !== speaker) {
      if (current) current.text = current.text.trim();
      current = { speaker, startMs: Math.max(0, Math.round((word.start ?? 0) * 1000)), text: '' };
      turns.push(current);
    }
    current.text += word.text;
  }
  if (current) current.text = current.text.trim();
  return turns.filter((turn) => turn.text.length > 0);
}

function turnsFromChannels(channels: NonNullable<z.infer<typeof transcriptSchema>['transcripts']>) {
  // Each provider transcript has one speaker. Attach its original spacing
  // to each word before sorting by time across channels.
  const words = channels.flatMap(({ channel_index, words }) => {
    const channel: z.infer<typeof wordSchema>[] = [];
    for (const word of words) {
      if (word.type === 'audio_event') continue;
      const previous = channel.at(-1);
      if (word.type === 'spacing') {
        if (previous) previous.text += word.text;
      } else channel.push({ ...word, speaker_id: `speaker_${channel_index}` });
    }
    return channel;
  });
  return turnsFromWords(words.sort((a, b) => (a.start ?? 0) - (b.start ?? 0)));
}

export function createSpeechRoute(options: SpeechOptions) {
  const transport = options.fetch ?? fetch;
  const upstream = (path: string) => new URL(path, options.upstream);
  const headers = () => ({ 'xi-api-key': options.apiKey ?? '' });

  async function start(claims: SpeechClaims, raw: unknown): Promise<SpeechStartResult> {
    const input = speechStartSchema.parse(raw);
    const form = new FormData();
    form.set('model_id', 'scribe_v3');
    form.set('diarize', input.channels ? 'false' : 'true');
    if (input.channels) form.set('use_multi_channel', 'true');
    else form.set('infer_speaker_names', 'true');
    form.set('tag_audio_events', 'false');
    form.set('webhook', 'true');
    // The delivery brings this back; it is how a delivery finds the attempt (§4.2).
    form.set('webhook_metadata', JSON.stringify({ attempt: claims.attemptId }));
    if (options.webhookId) form.set('webhook_id', options.webhookId);
    if (options.send === 'bytes') {
      const audio = await transport(input.audioUrl, { signal: AbortSignal.timeout(300_000) });
      if (!audio.ok || !audio.body) return { state: 'refused', status: 424 };
      form.set('file', new Blob([await audio.arrayBuffer()], { type: input.mediaType }), 'audio');
    } else form.set('source_url', input.audioUrl);
    let response: Response;
    try {
      response = await transport(upstream('/v1/speech-to-text'), {
        method: 'POST',
        headers: headers(),
        body: form,
        signal: AbortSignal.timeout(120_000),
      });
    } catch {
      // The provider may have the audio: never send this attempt again.
      return { state: 'unknown' };
    }
    if (response.status >= 500 || response.status === 408) return { state: 'unknown' };
    if (!response.ok) return { state: 'refused', status: response.status };
    const body = z
      .object({ transcription_id: z.string().min(1).nullish(), request_id: z.string().nullish() })
      .safeParse(await response.json().catch(() => null));
    if (!body.success || !body.data.transcription_id) return { state: 'unknown' };
    return {
      state: 'sent',
      providerId: body.data.transcription_id,
      requestId: body.data.request_id ?? null,
    };
  }

  async function result(raw: unknown): Promise<SpeechResult | Response> {
    const { providerId } = speechIdSchema.parse(raw);
    const response = await transport(
      upstream(`/v1/speech-to-text/transcripts/${encodeURIComponent(providerId)}`),
      { headers: headers(), signal: AbortSignal.timeout(120_000) },
    );
    // Not found covers a job still running and one that failed alike.
    if (response.status === 404) return { state: 'pending' };
    if (!response.ok)
      return error(502, 'provider_unavailable', `speech provider answered ${response.status}`);
    const body = transcriptSchema.parse(await response.json());
    return {
      state: 'ready',
      turns: body.transcripts ? turnsFromChannels(body.transcripts) : turnsFromWords(body.words),
      language: body.language_code ?? body.transcripts?.[0]?.language_code ?? null,
      speakerNames: body.speaker_names ?? null,
      durationSeconds: body.audio_duration_secs ?? null,
    };
  }

  async function remove(raw: unknown): Promise<{ deleted: boolean } | Response> {
    const { providerId } = speechIdSchema.parse(raw);
    const response = await transport(
      upstream(`/v1/speech-to-text/transcripts/${encodeURIComponent(providerId)}`),
      { method: 'DELETE', headers: headers(), signal: AbortSignal.timeout(60_000) },
    );
    // A job still running answers "not found" too; the caller sends it again later.
    if (response.ok || response.status === 404) return { deleted: response.ok };
    return error(502, 'provider_unavailable', `speech provider answered ${response.status}`);
  }

  /** Handles `/speech/<call>`; `path` is the part after the proxy's prefix. */
  return async function speech(request: Request, path: string): Promise<Response> {
    if (!options.apiKey)
      return error(
        503,
        'speech_unavailable',
        'this server has no speech key (RETAINER_SPEECH_API_KEY)',
      );
    if (request.method !== 'POST') return error(405, 'method_not_allowed', 'POST only');
    const token =
      request.headers.get('x-api-key') ?? bearerToken(request.headers.get('authorization')) ?? '';
    let claims: SpeechClaims;
    try {
      claims = await options.tokens.verifySpeech(token);
    } catch {
      return error(401, 'unauthorized', 'speech credential is invalid or expired');
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return error(400, 'invalid_json', 'the body is not JSON');
    }
    try {
      const call = path.slice(SPEECH_PATH.length);
      // The token opens one call on one target, both set by the worker.
      const target =
        call === '/start'
          ? speechTarget(speechStartSchema.parse(body).audioUrl)
          : speechIdSchema.parse(body).providerId;
      if (`/${claims.call}` !== call || claims.target !== target)
        return error(403, 'forbidden', 'the speech credential does not cover this request');
      const answer =
        call === '/start'
          ? await start(claims, body)
          : call === '/result'
            ? await result(body)
            : call === '/delete'
              ? await remove(body)
              : error(404, 'not_found', 'no such speech call');
      return answer instanceof Response ? answer : json(answer);
    } catch (failure) {
      if (failure instanceof z.ZodError)
        return error(400, 'invalid_request', 'invalid speech request');
      return error(502, 'provider_unavailable', 'the speech provider could not be reached');
    }
  };
}
