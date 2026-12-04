import { createHash } from 'node:crypto';
import { z } from 'zod';

/**
 * The speech route on the model proxy (recording spec §6.2): three calls,
 * start a job from an audio address, fetch its result, delete the
 * provider's copy. The transcribe job calls it over HTTP with a speech
 * token, so the worker never holds the provider key and never imports the
 * proxy. The shapes here are the contract between the two.
 */

/** Under the model proxy's origin: `/speech/start`, `/speech/result`, `/speech/delete`. */
export const SPEECH_PATH = '/speech';

export const speechStartSchema = z.strictObject({
  /** A signed address the provider (or, in bytes mode, the route) reads the audio from. */
  audioUrl: z.url().max(8000),
  mediaType: z.string().min(1).max(150),
  channels: z.literal(2).optional(),
});

/**
 * How a start ended. `sent`: the provider took the job. `refused`: it said
 * no clearly, and a new attempt may be tried. `unknown`: no clear answer
 * (a timeout, a dropped connection, a server error), so the provider may
 * have the audio and the attempt must not be sent again.
 */
export const speechStartResultSchema = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('sent'),
    providerId: z.string().min(1).max(200),
    requestId: z.string().max(200).nullable(),
  }),
  z.strictObject({ state: z.literal('refused'), status: z.number().int() }),
  z.strictObject({ state: z.literal('unknown') }),
]);
export type SpeechStartResult = z.infer<typeof speechStartResultSchema>;

/** What a start's token is bound to: the audio address, by its SHA-256. */
export const speechTarget = (audioUrl: string) =>
  createHash('sha256').update(audioUrl).digest('hex');

export const speechIdSchema = z.strictObject({ providerId: z.string().min(1).max(200) });

export const speechTurnSchema = z.strictObject({
  speaker: z.string().min(1).max(50),
  startMs: z.number().int().min(0),
  text: z.string(),
});

/**
 * A result. `pending` covers a job still running and one that failed: the
 * provider answers "not found" for both, so only a deadline ends the wait.
 */
export const speechResultSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('pending') }),
  z.strictObject({
    state: z.literal('ready'),
    turns: z.array(speechTurnSchema),
    language: z.string().max(20).nullable(),
    /** The provider's guess at who each label is; stored, never used (§8.2). */
    speakerNames: z.record(z.string(), z.string()).nullable(),
    durationSeconds: z.number().nullable(),
  }),
]);
export type SpeechResult = z.infer<typeof speechResultSchema>;

export const speechDeleteResultSchema = z.strictObject({ deleted: z.boolean() });
