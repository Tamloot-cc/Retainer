import type { Sql } from '../db/client.js';
import { inWorkspace, type Tx } from '../db/tx.js';
import {
  SPEECH_PATH,
  speechDeleteResultSchema,
  speechResultSchema,
  speechStartResultSchema,
  speechTarget,
} from '../extension-runtime/speech.js';
import type { RunTokens, SpeechClaims } from '../extension-runtime/tokens.js';
import type { FileStorage } from '../file-storage/contract.js';
import { storeLateTranscript } from '../recordings/log.js';
import { held, lockRow, move } from '../recordings/moves.js';
import { ADDRESS_SECONDS } from '../recordings/service.js';
import { recallHostSpeaker } from '../recordings/speakers.js';
import type { RecordingRow } from '../recordings/types.js';
import type { RecordingTranscriber } from './recordings.js';

/**
 * The `transcribe` job (recording spec §6.2). Every request to the provider
 * is an attempt, written before anything is sent. A start with no clear
 * answer is never sent again: the recording waits on the attempt it has,
 * fetching the result by its ID, and only the deadline ends the wait.
 */

/** A transcription that has not arrived after this long fails (§6.2). */
export const TRANSCRIPTION_DEADLINE_MS = 6 * 60 * 60 * 1000;
/** A start the provider refuses clearly is tried this many times. */
const REFUSALS = 3;
/** Speech route calls the worker makes, over HTTP with a speech token. */
export type SpeechClient = {
  call(
    path: '/start' | '/result' | '/delete',
    claims: Omit<SpeechClaims, 'call'>,
    body: unknown,
    /** Ends the call sooner than the client's own timeout. */
    signal?: AbortSignal,
  ): Promise<unknown>;
};

/** Calls the speech route at `origin` (the model proxy's base URL). */
export function httpSpeechClient(
  origin: string,
  tokens: Pick<RunTokens, 'issueSpeech'>,
  transport: typeof fetch = fetch,
): SpeechClient {
  const base = origin.replace(/\/$/, '');
  return {
    async call(path, claims, body, signal) {
      const token = await tokens.issueSpeech({
        ...claims,
        call: path.slice(1) as SpeechClaims['call'],
      });
      const response = await transport(`${base}${SPEECH_PATH}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': token },
        body: JSON.stringify(body),
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(330_000)])
          : AbortSignal.timeout(330_000),
      });
      if (!response.ok) throw new Error(`speech route answered ${response.status}`);
      return response.json();
    },
  };
}

type AttemptRow = {
  id: string;
  state: 'sending' | 'sent' | 'unknown' | 'refused' | 'done' | 'failed' | 'abandoned';
  provider_id: string | null;
  request_id: string | null;
  created_at: Date;
  sent_at: Date | null;
  finished_at: Date | null;
};

/**
 * The seconds an attempt is charged before the provider measures them: the
 * saved length, or for a recording with none (a seal by the server, a file
 * the browser could not time) its size at 32 kbit/s, which overstates speech
 * audio rather than understating it.
 */
export function audioSeconds(
  row: Pick<RecordingRow, 'duration_ms' | 'audio_bytes' | 'media_type'>,
) {
  const bytes = Number(row.audio_bytes ?? 0);
  // No saved length (a web recording the server sealed): the stored size at
  // the web recorder's 64 kbit/s.
  if (!row.duration_ms || row.duration_ms <= 0) return Math.max(1, Math.ceil(bytes / 8000));
  // The sealed length is the client's word: it is charged as given unless
  // the stored size is more than the highest plausible bitrate allows for
  // it, so an honest recording is never overcharged. The provider's
  // measured length corrects the charge once the result is back.
  const plausible = Math.ceil(bytes / maxBytesPerSecond(row.media_type));
  return Math.max(1, Math.ceil(row.duration_ms / 1000), plausible);
}

const LOSSLESS = new Set(['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/flac', 'audio/x-flac']);

/**
 * The highest bitrate a recording of this type plausibly has. It only bounds
 * an understated length, so it is generous: 8 Mbit/s for video, CD quality
 * for lossless audio, 320 kbit/s for compressed audio.
 */
function maxBytesPerSecond(mediaType: string) {
  if (mediaType.startsWith('video/')) return 1_000_000;
  return LOSSLESS.has(mediaType) ? 176_400 : 40_000;
}

/** Every minute for the first hour, then every 5 minutes (§6.2). */
function pollDelaySeconds(attempt: AttemptRow) {
  return Date.now() - attempt.created_at.getTime() < 3_600_000 ? 60 : 300;
}

export class Transcription implements RecordingTranscriber {
  constructor(
    private readonly sql: Sql,
    private readonly storage: FileStorage,
    private readonly speech: SpeechClient,
    private readonly options: { send?: 'address' | 'bytes'; notes?: boolean } = {},
  ) {}

  private release(tx: Tx, id: string, seconds: number) {
    return tx`update recordings set lease_until=null,
      due_at=clock_timestamp()+${seconds}*interval '1 second' where id=${id}`;
  }

  async step(workspace: string, row: RecordingRow): Promise<void> {
    if (!row.attempt_id) {
      if (row.audio_key) return this.start(workspace, row);
      // The audio was erased before anything was sent: nothing to write out (§11).
      await inWorkspace(this.sql, workspace, async (tx) => {
        const fresh = await held(tx, row);
        if (!fresh || fresh.attempt_id) return;
        if (fresh.status === 'joined')
          await tx`update recordings set transcript='failed',due_at=clock_timestamp(),lease_until=null where id=${row.id}`;
        else
          await tx`update recordings set transcript='failed',lease_until=null where id=${row.id}`;
      });
      return;
    }
    // A sent attempt is polled without its audio: erasing the audio after the
    // provider took it must not strand the provider's copy.
    const [attempt] = await inWorkspace(
      this.sql,
      workspace,
      (tx) => tx<AttemptRow[]>`select * from transcription_attempts where id=${row.attempt_id}`,
    );
    if (!attempt) throw new Error('a recording names an attempt that does not exist');
    if (Date.now() - attempt.created_at.getTime() > TRANSCRIPTION_DEADLINE_MS)
      return this.giveUp(workspace, row, attempt);
    const providerId = attempt.provider_id ?? attempt.request_id;
    if (!providerId) {
      // The answer to the start was lost: only a delivery can bring an ID.
      await inWorkspace(this.sql, workspace, async (tx) => {
        if (await held(tx, row)) await this.release(tx, row.id, 300);
      });
      return;
    }
    const result = speechResultSchema.parse(
      await this.speech.call(
        '/result',
        { workspaceId: workspace, recordingId: row.id, attemptId: attempt.id, target: providerId },
        { providerId },
      ),
    );
    await inWorkspace(this.sql, workspace, async (tx) => {
      const fresh = await lockRow(tx, row.id);
      if (!fresh) return;
      if (fresh.attempt_id !== attempt.id) {
        // The recording retired this attempt (discarded, tried again, past its
        // deadline): drop the result and delete the provider's copy.
        await tx`update transcription_attempts set state='abandoned',finished_at=coalesce(finished_at,clock_timestamp()),
          delete_due_at=clock_timestamp() where id=${attempt.id} and state<>'done'`;
        return;
      }
      // Another worker holds the recording now: leave its attempt alone.
      if (String(fresh.fence) !== String(row.fence)) return;
      if (result.state === 'pending') {
        await this.release(tx, row.id, pollDelaySeconds(attempt));
        return;
      }
      // A delivery's request_id fetched it: that is the provider's ID. The
      // provider's measured length corrects an estimated one.
      await tx`update transcription_attempts set state='done',provider_id=coalesce(provider_id,${providerId}),
          audio_seconds=coalesce(${result.durationSeconds === null ? null : Math.ceil(result.durationSeconds)}::int,audio_seconds),
          finished_at=clock_timestamp(),delete_due_at=clock_timestamp()
        where id=${attempt.id}`;
      await tx`update recordings set transcript='ready',turns=${tx.json(result.turns)},language=${result.language},
          provider_speaker_names=${result.speakerNames ? tx.json(result.speakerNames) : null},
          speakers=${tx.json(recallHostSpeaker(fresh, result.turns))},
          due_at=clock_timestamp(),lease_until=null,updated_at=clock_timestamp()
        where id=${row.id}`;
      if (fresh.status === 'done') {
        // Logged without text earlier: the body is stored now, as its first (§7).
        const [updated] = await tx<RecordingRow[]>`select * from recordings where id=${row.id}`;
        if (updated) await storeLateTranscript(tx, workspace, updated, this.options.notes);
      }
    });
  }

  /**
   * Signs the audio's address, writes the attempt, then sends it; never
   * sends one twice. Signing comes first, so a failure there sent nothing
   * and is simply tried again.
   */
  private async start(workspace: string, row: RecordingRow) {
    const audioKey = row.audio_key as string;
    const audio = await this.storage.downloadLong(
      audioKey,
      { mediaType: row.media_type, bytes: Number(row.audio_bytes) },
      ADDRESS_SECONDS,
      this.options.send === 'bytes' ? 'run' : 'public',
    );
    const attempt = await inWorkspace(this.sql, workspace, async (tx) => {
      const fresh = await held(tx, row);
      // Discarded, erased, tried again or logged meanwhile: send nothing.
      if (
        !fresh ||
        fresh.attempt_id ||
        fresh.audio_key !== audioKey ||
        fresh.transcript !== 'pending' ||
        (fresh.status !== 'joined' && fresh.status !== 'done')
      )
        return null;
      const seconds = audioSeconds(fresh);
      // Past the organization's monthly hours, recordings are stored and logged
      // without text. The allowance serializes admissions per organization.
      const [allowance] = await tx<{ cap_seconds: string | null; used_seconds: string }[]>`
        select * from retainer_transcription_allowance(${workspace})`;
      if (
        allowance?.cap_seconds !== null &&
        allowance?.cap_seconds !== undefined &&
        Number(allowance.used_seconds) + seconds > Number(allowance.cap_seconds)
      ) {
        await tx`update recordings set transcript=${fresh.status === 'done' ? 'failed' : 'off'},
          due_at=clock_timestamp(),lease_until=null where id=${row.id}`;
        return null;
      }
      const [created] = await tx<{ id: string }[]>`
        insert into transcription_attempts(workspace_id,recording_id,provider,audio_seconds)
        values(${workspace},${row.id},'elevenlabs',${seconds})
        returning id`;
      if (!created) throw new Error('attempt insert returned no row');
      await tx`update recordings set attempt_id=${created.id} where id=${row.id}`;
      return created.id;
    });
    if (!attempt) return;
    let answer: ReturnType<typeof speechStartResultSchema.parse>;
    try {
      answer = speechStartResultSchema.parse(
        await this.speech.call(
          '/start',
          {
            workspaceId: workspace,
            recordingId: row.id,
            attemptId: attempt,
            target: speechTarget(audio.url),
          },
          {
            audioUrl: audio.url,
            mediaType: row.media_type,
            ...(row.source === 'call' && { channels: 2 }),
          },
        ),
      );
    } catch {
      // The route itself failed: the provider may still have been called.
      answer = { state: 'unknown' };
    }
    await inWorkspace(this.sql, workspace, async (tx) => {
      if (answer.state === 'sent') {
        await tx`update transcription_attempts set state=case when state='sending' then 'sent' else state end,
            provider_id=${answer.providerId},request_id=${answer.requestId},sent_at=clock_timestamp(),
            delete_due_at=case when state='abandoned' then clock_timestamp() else delete_due_at end
          where id=${attempt}`;
      } else if (answer.state === 'unknown') {
        await tx`update transcription_attempts set state=case when state='sending' then 'unknown' else state end,
            sent_at=clock_timestamp() where id=${attempt}`;
      } else {
        await tx`update transcription_attempts set state='refused',finished_at=clock_timestamp() where id=${attempt}`;
      }
      const fresh = await held(tx, row);
      if (!fresh || fresh.attempt_id !== attempt) return;
      if (answer.state !== 'refused') {
        await this.release(tx, row.id, 60);
        return;
      }
      const [refused] = await tx<
        { n: number }[]
      >`select count(*)::int as n from transcription_attempts
        where recording_id=${row.id} and state='refused'`;
      if ((refused?.n ?? 0) >= REFUSALS) {
        // Spent: Try again starts counting afresh. A refused attempt was never
        // sent (no sent_at), so it never counts against the monthly hours.
        await tx`update transcription_attempts set state='failed'
          where recording_id=${row.id} and state='refused'`;
        await this.fail(tx, fresh);
      } else {
        await tx`update recordings set attempt_id=null where id=${row.id}`;
        await this.release(tx, row.id, 60);
      }
    });
  }

  private async fail(tx: Tx, row: RecordingRow) {
    if (row.status === 'joined') {
      await move(tx, row.id, 'joined', 'failed', {
        error: 'transcription_failed',
        attempt_id: null,
      });
    } else {
      // A late transcription of a logged recording: it stays logged, without text.
      await tx`update recordings set transcript='failed',attempt_id=null,lease_until=null where id=${row.id}`;
    }
  }

  /** After 6 hours the recording fails; its audio is kept, and a late result is dropped. */
  private async giveUp(workspace: string, row: RecordingRow, attempt: AttemptRow) {
    await inWorkspace(this.sql, workspace, async (tx) => {
      const fresh = await held(tx, row);
      await tx`update transcription_attempts set state='failed',finished_at=clock_timestamp(),
          delete_due_at=case when coalesce(provider_id,request_id) is null then null else clock_timestamp() end
        where id=${attempt.id} and state not in ('done','failed')`;
      if (fresh && fresh.attempt_id === attempt.id) await this.fail(tx, fresh);
    });
  }

  /**
   * Deletes the provider's copies (§6.2). The delete does not cover the
   * audio the provider read. A job that never returned may still store its
   * transcript after answering "not found", so it is deleted again a day later.
   */
  async deleteDue(workspace: string, signal: AbortSignal) {
    const due = await inWorkspace(
      this.sql,
      workspace,
      (tx) =>
        tx<(AttemptRow & { recording_id: string })[]>`
        select * from transcription_attempts where delete_due_at<=clock_timestamp()
        order by delete_due_at limit 20`,
    );
    let deleted = 0,
      failed = 0;
    for (const attempt of due) {
      if (signal.aborted) break;
      const providerId = attempt.provider_id ?? attempt.request_id;
      let ok = false;
      if (providerId)
        ok = await this.deleteAtProvider(workspace, attempt.recording_id, attempt.id, providerId);
      await inWorkspace(this.sql, workspace, async (tx) => {
        if (!providerId) {
          await tx`update transcription_attempts set delete_due_at=null where id=${attempt.id}`;
          return;
        }
        if (!ok) {
          await tx`update transcription_attempts set delete_due_at=clock_timestamp()+interval '1 hour' where id=${attempt.id}`;
          return;
        }
        // Done, or a day past its end: deleted for good. Otherwise once more in a day.
        await tx`update transcription_attempts set delete_due_at=case
            when state='done' or coalesce(finished_at,sent_at,created_at)<=clock_timestamp()-interval '24 hours' then null
            else coalesce(finished_at,sent_at,created_at)+interval '24 hours 1 minute' end
          where id=${attempt.id}`;
      });
      if (ok) deleted++;
      else if (providerId) failed++;
    }
    return { deleted, failed };
  }

  /** Asks the provider to delete one transcript; whether it answered that it did. */
  private async deleteAtProvider(
    workspaceId: string,
    recordingId: string,
    attemptId: string,
    providerId: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    try {
      speechDeleteResultSchema.parse(
        await this.speech.call(
          '/delete',
          { workspaceId, recordingId, attemptId, target: providerId },
          { providerId },
          signal,
        ),
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Deletes provider copies owed by workspaces removed for good (§11): the
   * removal copied them out of its cascade. Each is deleted, then once more
   * a day after its job, then forgotten.
   */
  async deleteOrphaned(discovery: Sql, deadline: number, signal: AbortSignal) {
    let deleted = 0,
      failed = 0;
    // One at a time, so a claim is never held while others are called.
    while (!signal.aborted && Date.now() < deadline) {
      const [owed] = await discovery<
        {
          attempt_id: string;
          workspace_id: string;
          recording_id: string;
          provider_id: string;
          tries: number;
        }[]
      >`select * from retainer_claim_transcript_deletions()`;
      if (!owed) break;
      const ok = await this.deleteAtProvider(
        owed.workspace_id,
        owed.recording_id,
        owed.attempt_id,
        owed.provider_id,
        // A stalled provider cannot hold the pass past the budget.
        AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]),
      );
      const [finished] = await discovery<{ acknowledged: boolean }[]>`
        select retainer_finish_transcript_deletion(
          ${owed.attempt_id}::uuid,${owed.tries}::int,${ok}) as acknowledged`;
      if (!finished?.acknowledged) continue;
      if (ok) deleted++;
      else failed++;
    }
    return { deleted, failed };
  }
}
