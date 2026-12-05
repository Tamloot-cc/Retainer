import { randomBytes } from 'node:crypto';
import type { Sql } from '../db/client.js';
import { inWorkspace } from '../db/tx.js';
import type { FileStorage, JoinPart } from '../file-storage/contract.js';
import { log as serverLog } from '../log.js';
import { logCallRecording } from '../recordings/customer-call.js';
import { eraseAudioOf, erasePartsOf, queueObjectErasure } from '../recordings/erasure.js';
import { logRecording, transcriptBody } from '../recordings/log.js';
import { held, move, NOW } from '../recordings/moves.js';
import type { RecallClient } from '../recordings/recall.js';
import { discardRow, SILENT_HOURS, sealByServer } from '../recordings/service.js';
import type { PartRow, RecordingRow } from '../recordings/types.js';
import { deleteRecallCopies, RECALL_COPY_TIMEOUT_MS, RecallIntake } from './recall-intake.js';
import { NOTES_LEASE_SECONDS, type NotesJob } from './recording-notes.js';

/**
 * The recording jobs (docs/specs/recording.md §4.2, §5.2, §5.3, §7, §11).
 * A recording row is its own queue entry: its status says which job is
 * due, `due_at` when, and a fenced lease keeps two workers off it. Workers
 * find due workspaces through `retainer_recordings_due`, as the executor
 * role, and do the work as the runtime role inside the workspace. No
 * transaction is held while storage or a provider is called.
 */

/** How long a worker holds a recording; a crashed worker's lease runs out. */
const LEASE_SECONDS = 600;
/** A listed part that has not arrived is waited for this long (§5.2). */
const MISSING_PART_WAIT_MS = 10 * 60 * 1000;
/** A join that keeps failing for this long fails for good (`join_failed`). */
const JOIN_GIVE_UP_MS = 60 * 60 * 1000;

/** The transcription step (§6), when this server transcribes. */
export interface RecordingTranscriber {
  /** Moves a recording's transcription on by one step; returns when it is next due. */
  step(workspaceId: string, row: RecordingRow): Promise<void>;
  /** Deletes the provider's copies of transcripts that are due (§6.2). */
  deleteDue(workspaceId: string, signal: AbortSignal): Promise<{ deleted: number; failed: number }>;
  /**
   * Deletes the provider's copies owed by workspaces removed for good (§11),
   * claimed through the discovery connection, until `deadline`.
   */
  deleteOrphaned(
    discovery: Sql,
    deadline: number,
    signal: AbortSignal,
  ): Promise<{ deleted: number; failed: number }>;
}

/** A job due for longer than this is logged as overdue, for an alarm (§13). */
export const OVERDUE_WARNING_SECONDS = 15 * 60;

/** How long one pass spends on deletes owed by removed workspaces. */
const ORPHAN_DELETE_BUDGET_MS = 30_000;

export type RecordingPass = {
  sealed: number;
  joined: number;
  logged: number;
  failed: number;
  discarded: number;
  erased: number;
  errors: number;
  /** How long the oldest due job has been waiting, at the end of the pass. */
  overdueSeconds: number;
};

export class RecordingMaintenance {
  private stopped = false;
  private readonly recallIntake: RecallIntake | undefined;
  private readonly shutdown = new AbortController();
  constructor(
    private readonly sql: Sql,
    private readonly discovery: Sql,
    private readonly storage: FileStorage,
    private readonly options: {
      transcriber?: RecordingTranscriber | undefined;
      recall?: RecallClient | undefined;
      recallLimits?: { maxBytes: number; quotaBytes: number } | undefined;
      notes?:
        | { available(): boolean; dispatch(job: NotesJob, signal: AbortSignal): Promise<void> }
        | undefined;
      log?: Pick<typeof serverLog, 'error' | 'warn'>;
    } = {},
  ) {
    if (options.recall && options.recallLimits)
      this.recallIntake = new RecallIntake(sql, storage, options.recall, options.recallLimits);
  }

  stop() {
    this.stopped = true;
    this.shutdown.abort();
  }

  async tick(options: { budgetMs?: number } = {}): Promise<RecordingPass> {
    const deadline = Date.now() + (options.budgetMs ?? 240_000);
    const pass: RecordingPass = {
      sealed: 0,
      joined: 0,
      logged: 0,
      failed: 0,
      discarded: 0,
      erased: 0,
      errors: 0,
      overdueSeconds: 0,
    };
    if (this.options.transcriber)
      try {
        // A slow provider cannot take the pass from live recordings.
        await this.options.transcriber.deleteOrphaned(
          this.discovery,
          Math.min(deadline, Date.now() + ORPHAN_DELETE_BUDGET_MS),
          this.shutdown.signal,
        );
      } catch (error) {
        pass.errors++;
        (this.options.log ?? serverLog).error(
          `Deleting transcripts of removed workspaces failed: ${(error as Error).message}`,
        );
      }
    const due = await this.discovery<{ workspace_id: string }[]>`
      select workspace_id from retainer_recordings_due(100)`;
    for (const { workspace_id: workspace } of due) {
      if (this.stopped || Date.now() >= deadline) break;
      try {
        pass.erased += await this.retention(workspace);
        if (this.options.transcriber)
          await this.options.transcriber.deleteDue(workspace, this.shutdown.signal);
        for (let count = 0; count < 50; count++) {
          if (this.stopped || Date.now() >= deadline) break;
          const row = await this.claim(workspace, deadline);
          if (!row) break;
          try {
            await this.step(workspace, row, pass, deadline);
            if (row.source === 'call' && row.status !== 'done')
              await logCallRecording(
                this.sql,
                workspace,
                row.id,
                transcriptBody,
                String(row.fence),
                !!this.options.notes,
              );
          } catch (error) {
            pass.errors++;
            (this.options.log ?? serverLog).error(
              `Recording ${row.id} step failed: ${(error as Error).message}`,
            );
            await this.release(workspace, row, 60);
          }
        }
      } catch (error) {
        pass.errors++;
        (this.options.log ?? serverLog).error(
          `Recording maintenance for workspace ${workspace} failed: ${(error as Error).message}`,
        );
      }
    }
    if (this.options.recall)
      await deleteRecallCopies(
        this.discovery,
        this.options.recall,
        this.shutdown.signal,
        Math.min(deadline, Date.now() + ORPHAN_DELETE_BUDGET_MS),
      );
    await this.measureOverdue(pass);
    return pass;
  }

  /** Logs a warning when a job has waited too long, whoever was to run it (§13). */
  private async measureOverdue(pass: RecordingPass) {
    const log = this.options.log ?? serverLog;
    try {
      const [row] = await this.discovery<{ seconds: number }[]>`
        select retainer_recordings_overdue() as seconds`;
      pass.overdueSeconds = row?.seconds ?? 0;
    } catch (error) {
      pass.errors++;
      log.error(`Measuring overdue recording jobs failed: ${(error as Error).message}`);
      return;
    }
    if (pass.overdueSeconds > OVERDUE_WARNING_SECONDS)
      log.warn(`Recording jobs overdue: the oldest has been due for ${pass.overdueSeconds} s`);
  }

  /** Claims one due recording with a fresh lease. */
  private claim(workspace: string, deadline: number): Promise<RecordingRow | null> {
    const canCopyRecall = deadline - Date.now() >= RECALL_COPY_TIMEOUT_MS;
    const canClaimNotes = this.options.notes?.available() ?? true;
    return inWorkspace(this.sql, workspace, async (tx) => {
      const [row] = await tx<RecordingRow[]>`
        update recordings set fence=fence+1,lease_until=clock_timestamp()+
          (case when notes_status='pending' then ${NOTES_LEASE_SECONDS}::int else ${LEASE_SECONDS}::int end)*interval '1 second'
        where id=(select id from recordings
          where (status in ('open','sealed','joined') or (status='done' and
            (transcript='pending' or (${canClaimNotes} and notes_status='pending'))))
            and due_at<=clock_timestamp() and (lease_until is null or lease_until<=clock_timestamp())
            -- Leave enough of this pass for a full download and storage copy.
            and (${canCopyRecall} or intake<>'recall' or status<>'sealed')
            -- Parts and audio live in the storage the recording was started on.
            and (notes_status='pending' or storage_id=${this.storage.id})
          order by due_at,id limit 1 for update skip locked)
        returning *`;
      return row ?? null;
    });
  }

  /** Lets the recording go; it is next due in `seconds`. Only the lease holder can. */
  private release(workspace: string, row: RecordingRow, seconds: number) {
    return inWorkspace(this.sql, workspace, async (tx) => {
      await tx`update recordings set lease_until=null,
          due_at=case when intake='recall' and status='open' and recall_wake<>${row.recall_wake}
            then clock_timestamp() else clock_timestamp()+${seconds}*interval '1 second' end
        where id=${row.id} and fence=${row.fence} and status=${row.status}`;
    });
  }

  private async step(workspace: string, row: RecordingRow, pass: RecordingPass, deadline: number) {
    if (row.intake === 'recall' && (row.status === 'open' || row.status === 'sealed')) {
      if (!this.recallIntake) return this.release(workspace, row, 600);
      return this.recallIntake.step(row, pass, this.shutdown.signal, deadline);
    }
    if (row.status === 'open') return this.silent(workspace, row, pass);
    if (row.status === 'sealed') return this.join(workspace, row, pass);
    if (row.status === 'joined' && row.transcript === 'pending') {
      if (this.options.transcriber) return this.options.transcriber.step(workspace, row);
      // No speech key: recordings are stored and logged without text (§6.1).
      await inWorkspace(this.sql, workspace, async (tx) => {
        if (await held(tx, row))
          await tx`update recordings set transcript='off',due_at=clock_timestamp(),lease_until=null where id=${row.id}`;
      });
      return;
    }
    if (row.status === 'joined') {
      const outcome = await logRecording(
        this.sql,
        workspace,
        row.id,
        String(row.fence),
        !!this.options.notes,
      );
      if (outcome === 'logged') pass.logged++;
      else if (outcome !== 'moved') pass.failed++;
      else if (row.source === 'call') await this.release(workspace, row, 5);
      return;
    }
    if (row.status === 'done' && row.notes_status === 'pending') {
      if (this.options.notes)
        return this.options.notes.dispatch(
          { workspaceId: workspace, id: row.id, fence: String(row.fence) },
          this.shutdown.signal,
        );
      await inWorkspace(this.sql, workspace, async (tx) => {
        if (await held(tx, row))
          await tx`update recordings set notes_status='off',notes_answer=null,lease_until=null,
            updated_at=clock_timestamp() where id=${row.id} and notes_status='pending'`;
      });
      return;
    }
    if (row.status === 'done' && row.transcript === 'pending') {
      if (this.options.transcriber) return this.options.transcriber.step(workspace, row);
      await inWorkspace(this.sql, workspace, async (tx) => {
        if (await held(tx, row))
          await tx`update recordings set transcript='off',lease_until=null where id=${row.id}`;
      });
    }
  }

  /**
   * A recording with no new part for 24 hours (§5.3): a live one is sealed
   * by the server with what arrived; an uploaded file is discarded, since
   * the start of a file may not play.
   */
  private async silent(workspace: string, row: RecordingRow, pass: RecordingPass) {
    await inWorkspace(this.sql, workspace, async (tx) => {
      const fresh = await held(tx, row);
      if (!fresh || fresh.status !== 'open') return;
      const [quiet] = await tx`select 1 from recordings where id=${row.id}
        and activity_at<=clock_timestamp()-${SILENT_HOURS}*interval '1 hour'`;
      if (!quiet) {
        await tx`update recordings set lease_until=null,
          due_at=activity_at+${SILENT_HOURS}*interval '1 hour' where id=${row.id}`;
        return;
      }
      if (fresh.source === 'upload') {
        await discardRow(tx, fresh);
        pass.discarded++;
      } else {
        await sealByServer(tx, fresh);
        await tx`update recordings set lease_until=null where id=${row.id}`;
        pass.sealed++;
      }
    });
  }

  /**
   * The join (§5.2): concatenates the listed parts into one audio object,
   * checking each stored part's size and hash. A listed part that has not
   * arrived is waited for; a seal by the server takes the unbroken run of
   * stored parts from index 0.
   */
  private async join(workspace: string, row: RecordingRow, pass: RecordingPass) {
    const parts = await inWorkspace(
      this.sql,
      workspace,
      (tx) =>
        tx<PartRow[]>`
        select index,bytes,sha256,object_key from recording_parts
        where recording_id=${row.id} order by index`,
    );
    const toJoin = (list: readonly PartRow[]): JoinPart[] =>
      list.map((p) => ({ key: p.object_key, bytes: p.bytes, sha256: p.sha256 }));
    let listed: PartRow[] =
      row.part_count === null
        ? parts.filter((p, i) => p.index === i)
        : parts.filter((p) => p.index < (row.part_count as number));
    const signal = AbortSignal.any([
      this.shutdown.signal,
      AbortSignal.timeout(LEASE_SECONDS * 900),
    ]);
    // The target is saved on the row before storage is called, so discard,
    // the workspace cascade and the next try can erase it even when the
    // object was written and the answer was lost. A target an earlier try
    // left behind is queued for erasure first.
    const target = randomBytes(32).toString('hex');
    const claimed = await inWorkspace(this.sql, workspace, async (tx) => {
      const fresh = await held(tx, row);
      if (!fresh || fresh.status !== 'sealed') return false;
      if (fresh.audio_key)
        await queueObjectErasure(tx, workspace, fresh.storage_id, fresh.audio_key);
      await tx`update recordings set audio_key=${target},audio_bytes=null,audio_sha256=null
        where id=${row.id}`;
      return true;
    });
    if (!claimed) return;
    let result: Awaited<ReturnType<FileStorage['join']>>;
    try {
      if (row.part_count !== null && listed.length !== row.part_count)
        throw new Error('a listed part has no row');
      if (!listed.length) result = { ok: false, missing: [] };
      else {
        result = await this.storage.join(toJoin(listed), target, row.media_type, signal);
        // A seal by the server keeps what played up to the first gap.
        if (!result.ok && row.part_count === null) {
          listed = listed.slice(0, Math.min(...result.missing));
          result = listed.length
            ? await this.storage.join(toJoin(listed), target, row.media_type, signal)
            : { ok: false, missing: [] };
        }
      }
    } catch (error) {
      const old = Date.now() - (row.sealed_at?.getTime() ?? Date.now()) > JOIN_GIVE_UP_MS;
      if (!old) {
        await this.release(workspace, row, 60);
        throw error;
      }
      await inWorkspace(this.sql, workspace, async (tx) => {
        const fresh = await held(tx, row);
        if (!fresh) return;
        // The target was never written, or only partly: it is not audio.
        if (fresh.audio_key)
          await queueObjectErasure(tx, workspace, fresh.storage_id, fresh.audio_key);
        await move(tx, row.id, 'sealed', 'failed', { error: 'join_failed', audio_key: null });
      });
      pass.failed++;
      return;
    }
    await inWorkspace(this.sql, workspace, async (tx) => {
      const fresh = await held(tx, row);
      if (!result.ok) {
        if (!fresh || fresh.status !== 'sealed') return;
        // Nothing was joined; forget the target (erasing it if anything landed).
        await queueObjectErasure(tx, workspace, fresh.storage_id, target);
        await tx`update recordings set audio_key=null where id=${row.id} and audio_key=${target}`;
        if (row.part_count === null) {
          // A seal by the server with no stored part: nothing to keep.
          await discardRow(tx, fresh);
          pass.discarded++;
          return;
        }
        const waited = Date.now() - (fresh.sealed_at?.getTime() ?? 0);
        if (waited < MISSING_PART_WAIT_MS) {
          await tx`update recordings set lease_until=null,due_at=clock_timestamp()+interval '30 seconds' where id=${row.id}`;
          return;
        }
        await move(tx, row.id, 'sealed', 'failed', { error: 'missing_parts' });
        pass.failed++;
        return;
      }
      if (!fresh || fresh.status !== 'sealed' || fresh.audio_key !== target) {
        // Discarded while joining: the new object belongs to nobody.
        await queueObjectErasure(tx, workspace, row.storage_id, target);
        return;
      }
      const moved = await move(tx, row.id, 'sealed', 'joined', {
        part_count: listed.length,
        audio_key: target,
        audio_bytes: result.bytes,
        audio_sha256: result.sha256,
        // The server's own measure, in place of the length the client sent.
        ...(result.durationMs ? { duration_ms: result.durationMs } : {}),
        transcript: 'pending',
        due_at: NOW,
        lease_until: null,
      });
      if (!moved) throw new Error('joining a held sealed recording failed');
      // Every part the recording was issued an address for, listed or not.
      await erasePartsOf(tx, row.id);
      pass.joined++;
    });
  }

  /** Erases audio past the workspace's Keep audio setting (§11). */
  private retention(workspace: string): Promise<number> {
    return inWorkspace(this.sql, workspace, async (tx) => {
      const due = await tx<{ id: string }[]>`
        select r.id from recordings r join recording_settings s on s.workspace_id=r.workspace_id
        where s.keep_audio_days is not null and r.audio_key is not null and r.status in ('done','failed')
          and r.started_at+s.keep_audio_days*interval '1 day'<=clock_timestamp()
        order by r.started_at limit 100 for update of r skip locked`;
      let erased = 0;
      for (const { id } of due) if (await eraseAudioOf(tx, id)) erased++;
      return erased;
    });
  }
}
