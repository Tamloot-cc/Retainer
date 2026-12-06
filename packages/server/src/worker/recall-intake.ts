import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, open, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { RECORDING_LIMITS } from '@retainer/shared';
import { z } from 'zod';
import type { Sql } from '../db/client.js';
import { inWorkspace } from '../db/tx.js';
import { AudioLength } from '../file-storage/audio-length.js';
import type { FileStorage } from '../file-storage/contract.js';
import { log } from '../log.js';
import { queueObjectErasure } from '../recordings/erasure.js';
import { held, lockRow, move, NOW } from '../recordings/moves.js';
import {
  type RecallClient,
  type RecallRecording,
  recallJson,
  recallRefSchema,
} from '../recordings/recall.js';
import { discardRow, lockRecordingBudget, recordingUsage } from '../recordings/service.js';
import type { RecordingRow } from '../recordings/types.js';

const HOUR = 60 * 60 * 1000;
const OPEN_DEADLINE = 24 * HOUR;
export const RECALL_COPY_TIMEOUT_MS = 3 * 60 * 1000;
const mediaType = 'audio/mpeg';

class OversizedRecallAudio extends Error {}

type RecallPass = { sealed: number; joined: number; failed: number; discarded: number };
type Limits = { maxBytes: number; quotaBytes: number };

const participant = z.object({
  id: z.number().int(),
  name: z.string().nullish(),
  is_host: z.boolean().nullish(),
});
const timeline = z.array(
  z.object({
    participant,
    start_timestamp: z.object({ relative: z.number().min(0) }),
    end_timestamp: z.object({ relative: z.number().positive() }),
  }),
);
const titleSchema = z.object({ title: z.string().nullish(), meeting_title: z.string().nullish() });

export class RecallIntake {
  constructor(
    private readonly sql: Sql,
    private readonly storage: FileStorage,
    private readonly recall: RecallClient,
    private readonly limits: Limits,
  ) {}

  async step(row: RecordingRow, pass: RecallPass, shutdown: AbortSignal, deadline: number) {
    const ref = recallRefSchema.safeParse(row.provider_ref).data;
    if (ref && ref.region !== this.recall.region) throw new Error('Recall region changed');
    const age = Date.now() - row.created_at.getTime();
    const signal = AbortSignal.any([
      shutdown,
      AbortSignal.timeout(Math.max(1, Math.min(RECALL_COPY_TIMEOUT_MS, deadline - Date.now()))),
    ]);
    if (row.status === 'open') {
      const upload = ref ? await this.recall.upload(ref.uploadId, signal) : null;
      await inWorkspace(this.sql, row.workspace_id, async (tx) => {
        const fresh = await held(tx, row);
        if (fresh?.status !== 'open') return;
        // A worker can claim a reservation while start is allocating it.
        // Recheck the new provider upload immediately, including at expiry.
        if (!ref && fresh.provider_ref) {
          await tx`update recordings set lease_until=null,due_at=clock_timestamp() where id=${row.id}`;
        } else if (upload?.status.code === 'complete' && upload.recording_id) {
          await move(tx, row.id, 'open', 'sealed', {
            sealed_at: NOW,
            due_at: NOW,
            lease_until: null,
          });
          pass.sealed++;
        } else if (upload?.status.code === 'failed') {
          await move(tx, row.id, 'open', 'failed', { error: 'provider_failed' });
          pass.failed++;
        } else if (age >= OPEN_DEADLINE && String(row.recall_wake) === String(fresh.recall_wake)) {
          if (upload?.status.code === 'complete') {
            await move(tx, row.id, 'open', 'failed', { error: 'provider_failed' });
            pass.failed++;
          } else {
            await discardRow(tx, fresh);
            pass.discarded++;
          }
        } else {
          await tx`update recordings set lease_until=null,due_at=case when recall_wake<>${row.recall_wake}
            then clock_timestamp()
            when ${age}::bigint<${8 * HOUR} then least(clock_timestamp()+interval '10 minutes',created_at+interval '8 hours')
            else created_at+interval '24 hours' end where id=${row.id}`;
        }
      });
      return;
    }
    if (!ref || row.status !== 'sealed') return;
    let target: string | undefined;
    try {
      const upload = await this.recall.upload(ref.uploadId, signal);
      const remote = upload?.recording_id
        ? await this.recall.recording(upload.recording_id, ref.uploadId, signal)
        : null;
      const media = remote?.media_shortcuts?.audio_mixed;
      const audioUrl = media?.data?.download_url;
      const failed =
        !upload ||
        upload.status.code === 'failed' ||
        remote?.status.code === 'failed' ||
        remote?.status.code === 'deleted' ||
        media?.status.code === 'failed' ||
        media?.status.code === 'deleted' ||
        (remote?.status.code === 'done' && (!media || (media.status.code === 'done' && !audioUrl)));
      if (failed) {
        await this.failCopy(row, 'provider_failed', pass);
        return;
      }
      if (!audioUrl || media?.status.code !== 'done' || !remote)
        throw new Error('Recall audio is still processing');

      const spool = await this.download(audioUrl, signal);
      try {
        // Bound the time spent waiting on optional metadata separately from audio.
        const metadata = await this.metadata(
          remote,
          AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
        );
        const key = randomBytes(32).toString('hex');
        const reserved = await inWorkspace(this.sql, row.workspace_id, async (tx) => {
          await lockRecordingBudget(tx, row.workspace_id);
          const fresh = await held(tx, row);
          if (fresh?.status !== 'sealed') return false;
          const alreadyReserved = Number(fresh.audio_bytes ?? 0);
          if ((await recordingUsage(tx)) - alreadyReserved + spool.bytes > this.limits.quotaBytes)
            throw new Error('workspace recording storage is full');
          if (fresh.audio_key)
            await queueObjectErasure(tx, row.workspace_id, row.storage_id, fresh.audio_key);
          await tx`update recordings set audio_key=${key},audio_bytes=${spool.bytes},audio_sha256=null
            where id=${row.id}`;
          return true;
        });
        if (!reserved) return;
        target = key;
        const transfer = await this.storage.uploadLong(
          key,
          {
            mediaType,
            bytes: spool.bytes,
            sha256: spool.sha256,
          },
          300,
          'control',
        );
        const stream = spool.file.createReadStream({ start: 0, autoClose: false });
        try {
          const request: RequestInit & { duplex: 'half' } = {
            method: 'PUT',
            headers: { ...transfer.headers, 'content-length': String(spool.bytes) },
            body: Readable.toWeb(stream) as ReadableStream<Uint8Array>,
            duplex: 'half',
            redirect: 'error',
            signal,
          };
          const response = await fetch(transfer.url, request);
          await response.body?.cancel();
          if (!response.ok) throw new Error('recording storage rejected the copy');
        } finally {
          stream.destroy();
        }
        await inWorkspace(this.sql, row.workspace_id, async (tx) => {
          const fresh = await lockRow(tx, row.id);
          if (fresh?.audio_key !== key) {
            await queueObjectErasure(tx, row.workspace_id, row.storage_id, key);
            return;
          }
          if (fresh.status !== 'sealed' || String(fresh.fence) !== String(row.fence)) return;
          await tx`update recordings set
            title=coalesce(title,case when calendar_entry is null then ${metadata.title}::text end),
            attendee_names=${tx.json(cleanNames([...fresh.attendee_names, ...metadata.names]))},
            provider_speaker_timeline=${tx.json(metadata.timeline)}
            where id=${row.id}`;
          if (
            !(await move(tx, row.id, 'sealed', 'joined', {
              audio_key: key,
              audio_bytes: spool.bytes,
              audio_sha256: spool.sha256,
              duration_ms: spool.durationMs,
              transcript: 'pending',
              due_at: NOW,
              lease_until: null,
            }))
          )
            throw new Error('joining a held Recall recording failed');
          pass.joined++;
        });
      } finally {
        await spool.file.close();
      }
    } catch (error) {
      if (target) await this.retireTarget(row, target);
      if (error instanceof OversizedRecallAudio) {
        log.warn('Recall audio exceeds the configured recording size limit', {
          recordingId: row.id,
        });
        await this.failCopy(row, 'join_failed', pass);
        return;
      }
      if (Date.now() - (row.sealed_at?.getTime() ?? Date.now()) >= HOUR) {
        await this.failCopy(row, 'join_failed', pass);
        return;
      }
      // SQL errors and transport errors can contain sensitive URLs or credentials.
      throw new Error('Recall hand-over will be retried');
    }
  }

  private async failCopy(
    row: RecordingRow,
    reason: 'provider_failed' | 'join_failed',
    pass: RecallPass,
  ) {
    await inWorkspace(this.sql, row.workspace_id, async (tx) => {
      const fresh = await held(tx, row);
      if (fresh?.status !== 'sealed') return;
      if (fresh.audio_key)
        await queueObjectErasure(tx, row.workspace_id, row.storage_id, fresh.audio_key);
      await move(tx, row.id, 'sealed', 'failed', {
        error: reason,
        audio_key: null,
        audio_bytes: null,
      });
      pass.failed++;
    });
  }

  private async retireTarget(row: RecordingRow, target: string) {
    await inWorkspace(this.sql, row.workspace_id, async (tx) => {
      const fresh = await lockRow(tx, row.id);
      if (fresh?.audio_key === target) {
        // The row still owns these bytes. Leave a newer holder's reservation
        // or a committed join attached even if our response was lost.
        if (fresh.status !== 'sealed' || String(fresh.fence) !== String(row.fence)) return;
        await tx`update recordings set audio_key=null,audio_bytes=null where id=${row.id}`;
      }
      await queueObjectErasure(tx, row.workspace_id, row.storage_id, target);
    });
  }

  private async download(url: string, signal: AbortSignal) {
    const response = await this.recall.media(url, signal);
    const size = Number(response.headers.get('content-length') ?? 0);
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Recall returned no audio');
    const directory = await mkdtemp(join(tmpdir(), 'retainer-recall-'));
    const path = join(directory, 'audio');
    const length = new AudioLength(mediaType, [{ bytes: size }]);
    const hash = createHash('sha256');
    let bytes = 0;
    let file: Awaited<ReturnType<typeof open>> | undefined;
    try {
      if (size > this.limits.maxBytes) throw new OversizedRecallAudio();
      file = await open(path, 'wx+', 0o600);
      // The descriptor owns the scratch bytes. A killed worker leaves no audio
      // on disk, even if its execution environment reuses /tmp.
      await unlink(path);
      await rmdir(directory);
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > this.limits.maxBytes) throw new OversizedRecallAudio();
        hash.update(value);
        await length.write(value);
        await file.writeFile(value);
      }
      if (!bytes || (size && size !== bytes)) throw new Error('Recall returned incomplete audio');
      return { bytes, sha256: hash.digest('hex'), durationMs: await length.end(), file };
    } catch (error) {
      await file?.close().catch(() => {});
      await unlink(path).catch(() => {});
      await rmdir(directory).catch(() => {});
      throw error;
    } finally {
      await reader.cancel().catch(() => {});
      await length.end();
    }
  }

  private async metadata(remote: RecallRecording, signal: AbortSignal) {
    const artifacts = remote.media_shortcuts;
    const details = artifacts?.participant_events?.data;
    const read = async (url: string | null | undefined) => {
      if (!url) return null;
      try {
        return await recallJson(await this.recall.media(url, signal));
      } catch {
        return null;
      }
    };
    const [people, turns, meeting] = await Promise.all([
      read(details?.participants_download_url),
      read(details?.speaker_timeline_download_url),
      read(artifacts?.meeting_metadata?.data?.download_url),
    ]);
    const parsedPeople = z.array(participant).safeParse(people).data ?? [];
    const parsedTurns = timeline.safeParse(turns).data ?? [];
    const parsedMeeting = titleSchema.safeParse(meeting).data;
    const title =
      [
        remote.title,
        remote.meeting_title,
        parsedMeeting?.title,
        parsedMeeting?.meeting_title,
        remote.metadata?.title,
      ]
        .find((value) => value?.trim())
        ?.trim()
        .slice(0, 500) ?? null;
    const hosts = new Set(parsedPeople.filter((p) => p.is_host === true).map((p) => p.id));
    const namesByParticipant = new Map(parsedPeople.map((person) => [person.id, person.name]));
    const slices = parsedTurns.flatMap((item) => {
      const startMs = Math.round(item.start_timestamp.relative * 1000);
      const endMs = Math.round(item.end_timestamp.relative * 1000);
      const [name] = cleanNames([
        item.participant.name ?? namesByParticipant.get(item.participant.id),
      ]);
      return endMs > startMs && endMs <= RECORDING_LIMITS.durationMs
        ? [
            {
              participantId: item.participant.id,
              startMs,
              endMs,
              host: item.participant.is_host === true || hosts.has(item.participant.id),
              ...(name ? { name } : {}),
            },
          ]
        : [];
    });
    return {
      names: cleanNames(
        [...parsedPeople, ...parsedTurns.map((item) => item.participant)].map((p) => p.name),
      ),
      timeline: slices,
      title,
    };
  }
}

/** Names are display metadata only. They never become CRM participant identities. */
export function cleanNames(names: readonly (string | null | undefined)[]) {
  const seen = new Map<string, string>();
  for (const raw of names) {
    const name = raw
      ?.replace(/\p{Cf}/gu, '')
      .trim()
      .slice(0, 200);
    const key = name?.toLowerCase();
    if (name && key && !['host', 'guest'].includes(key) && !seen.has(key)) seen.set(key, name);
  }
  return [...seen.values()].slice(0, 200);
}

/** Independent of the recording row so discards and workspace purges cannot lose this work. */
export async function deleteRecallCopies(
  sql: Sql,
  recall: RecallClient,
  signal: AbortSignal,
  deadline: number,
) {
  for (let count = 0; count < 25 && !signal.aborted && Date.now() < deadline; count++) {
    const [work] = await sql<{ upload_id: string; old: boolean; claimed_until: string }[]>`
      update recall_deletions set due_at=clock_timestamp()+case
        when created_at<clock_timestamp()-interval '2 days' then interval '1 hour'
        else interval '5 minutes' end
      where upload_id=(select upload_id from recall_deletions
        where region=${recall.region} and due_at<=clock_timestamp()
        order by due_at,upload_id limit 1 for update skip locked)
      returning upload_id,created_at<clock_timestamp()-interval '2 days' as old,
        due_at::text as claimed_until`;
    if (!work) return;
    const wait = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
    try {
      const upload = await recall.upload(work.upload_id, wait);
      if (upload) {
        const terminal = ['complete', 'failed'].includes(upload.status.code);
        // Keep the obligation even when Recall has not assigned the media ID yet.
        // Park old allocations that never started (Recall can assign an ID
        // to a placeholder). A signed delivery wakes it, including one
        // arriving while this worker is processing its status reply.
        if (!terminal) {
          if (work.old && upload.status.code === 'pending')
            await sql`update recall_deletions set due_at='infinity'
              where upload_id=${work.upload_id} and due_at=${work.claimed_until}::timestamptz`;
          continue;
        }
        if (upload.recording_id) await recall.erase(upload.recording_id, wait);
        else if (upload.status.code !== 'failed') continue;
      }
      await sql`delete from recall_deletions where upload_id=${work.upload_id}`;
    } catch {
      // The durable due_at set by claim will retry errors, including refusals to delete.
    }
  }
}
