import { retainedFloor } from '../db/change-cursor.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, lockExtension, lockSchemaShared } from '../db/tx.js';
import { failInstallation } from '../extension-runtime/lifecycle.js';
import { lockQueue } from '../extension-runtime/locks.js';
import type { ExtensionQueue } from '../extension-runtime/queue.js';
import type { Extensions } from '../extensions/service.js';
import type { RoutineMaintenance } from './routines.js';

/** Rows deleted per pruning transaction, so a writer waits for one batch at most. */
export const PRUNE_BATCH = 1000;

/** Durable cursors are in Postgres; the rotation hint merely keeps a full queue from starving peers. */
export class ChangeMaintenance {
  private stopped = false;
  private after: string | null = null;
  private pruneAfter = 0;
  private upgradeAfter = 0;
  stop() {
    this.stopped = true;
  }
  constructor(
    private readonly sql: Sql,
    private readonly discovery: Sql,
    private readonly queue?: ExtensionQueue,
    /**
     * Automatic upgrades (extensions/auto-upgrade.ts), checked at most once a
     * minute. Set only where no extension executor runs them.
     */
    private readonly upgrades?: Pick<Extensions, 'upgradeDue'>,
    /** Routine matching and schedules (routines spec §6.1), with their own budget. */
    private readonly routines?: Pick<RoutineMaintenance, 'maintain'>,
    /** Workspace agent delivery and upkeep have a budget independent of routine matching. */
    private readonly agents?: (deadline: number) => Promise<number>,
  ) {}
  /**
   * Deletes expired feed rows in bounded transactions until none are left,
   * the deadline passes or maintenance stops.
   */
  async pruneChanges(workspace: string, deadline = Number.POSITIVE_INFINITY, batch = PRUNE_BATCH) {
    let removed = 0;
    for (;;) {
      if (this.stopped || Date.now() >= deadline) return removed;
      const { count, done } = await this.pruneBatch(workspace, batch);
      removed += count;
      if (done) return removed;
    }
  }
  /**
   * One pruning transaction: it holds the counter lock only for its own
   * batch, and advances `retained_after` to what it deleted together with
   * the deletion, so feed readers and the dispatcher, which read without
   * the lock, see the marker whenever they could have missed a row.
   */
  async pruneBatch(workspace: string, batch = PRUNE_BATCH) {
    return inWorkspace(this.sql, workspace, async (tx) => {
      const [counter] = await tx<
        { position: string; retained_after: string }[]
      >`select position::text,retained_after::text from change_counters where workspace_id=${workspace} for update`;
      if (!counter) return { count: 0, done: true };
      const floor = await retainedFloor(tx, workspace, counter.position, counter.retained_after);
      if (BigInt(floor) <= BigInt(counter.retained_after)) return { count: 0, done: true };
      const rows = await tx<{ position: string }[]>`delete from record_changes
        where workspace_id=${workspace} and position in(select position from record_changes
          where workspace_id=${workspace} and position<=${floor}::bigint order by position limit ${batch})
        returning position::text`;
      const full = rows.length >= batch,
        reached = full
          ? rows.reduce((max, row) => (BigInt(row.position) > max ? BigInt(row.position) : max), 0n)
          : BigInt(floor);
      await tx`update change_counters set retained_after=${reached.toString()}::bigint where workspace_id=${workspace}`;
      return { count: rows.length, done: !full };
    });
  }
  async tick(options: { budgetMs?: number } = {}) {
    const budget = options.budgetMs ?? 240000;
    if (!Number.isInteger(budget) || budget < 1 || budget > 240000)
      throw new Error('invalid change maintenance budget');
    const deadline = Date.now() + budget;
    const maintenanceReserve =
      this.routines || this.agents ? Math.min(30_000, Math.floor(budget / 3)) : 0;
    const extensionDeadline = deadline - maintenanceReserve;
    let queued = 0,
      blocked = 0,
      pruned = 0,
      failed = 0;
    if (this.stopped) return { queued, blocked, pruned, failed };
    const due = this.queue ? await this.queue.discoverChanges(this.discovery, this.after) : [];
    for (const item of due) {
      if (this.stopped || Date.now() >= extensionDeadline) break;
      this.after = item.installation_id;
      try {
        const result = await this.queue?.dispatchChanges(item.workspace_id, item.installation_id);
        queued += result?.queued ?? 0;
        blocked += result?.blocked ?? 0;
      } catch {
        failed++;
      }
    }
    if (this.agents && !this.stopped && Date.now() < deadline) {
      const remaining = Math.min(30_000, deadline - Date.now());
      const agentBudget = this.routines ? Math.ceil(remaining / 2) : remaining;
      try {
        failed += await this.agents(Date.now() + agentBudget);
      } catch {
        failed++;
      }
    }
    if (this.routines && !this.stopped && Date.now() < deadline) {
      try {
        const result = await this.routines.maintain(Math.min(30000, deadline - Date.now()));
        queued += result.queued;
        failed += result.failed;
      } catch {
        failed++;
      }
    }
    if (this.upgrades && !this.stopped && Date.now() >= this.upgradeAfter) {
      this.upgradeAfter = Date.now() + 60000;
      failed += (await this.upgrades.upgradeDue(this.discovery)).failed;
    }
    if (this.stopped || Date.now() >= deadline || Date.now() < this.pruneAfter)
      return { queued, blocked, pruned, failed };
    this.pruneAfter = Date.now() + 60000;
    try {
      // Each call removes at most 1,000 rows per table; keep going while one
      // comes back full, so retention keeps up with a busy minute.
      for (;;) {
        const [batch] = await this.discovery<
          { calls: number; payloads: number; drafts: number; actions: number }[]
        >`
          select public.retainer_prune_model_calls() as calls,
            public.retainer_prune_model_call_payloads() as payloads,
            public.retainer_prune_feature_build_drafts() as drafts,
            public.retainer_prune_routine_actions() as actions`;
        if (
          !batch ||
          (batch.calls < 1000 && batch.payloads < 1000 && batch.drafts < 100 && batch.actions < 100)
        )
          break;
        if (this.stopped || Date.now() >= deadline) break;
      }
    } catch {
      failed++;
    }
    const expired = await this.discovery<
      { workspace_id: string }[]
    >`select * from retainer_change_retention_due(1000)`;
    for (const { workspace_id: workspace } of expired) {
      if (this.stopped || Date.now() >= deadline) break;
      try {
        pruned += await inWorkspace(this.sql, workspace, async (tx) => {
          await lockSchemaShared(tx, workspace);
          const installations = await tx<{ id: string; registration_id: string }[]>`
            select id,registration_id from extension_installations order by registration_id,id`;
          for (const installation of installations) {
            await lockExtension(tx, workspace, installation.registration_id, true);
            await lockQueue(tx, workspace, installation.id);
          }
          const locked = await tx<
            {
              id: string;
              generation: number;
              release_digest: string;
              setup_kind: string;
            }[]
          >`select id,generation,release_digest,setup_kind from extension_installations
            where id=any(${installations.map((row) => row.id)}::uuid[])`;
          const current = new Map(locked.map((row) => [row.id, row]));
          const expired = await tx<
            {
              id: string;
              installation_id: string;
              generation: number;
              release_digest: string;
              trigger_kind: string;
              connection_id: string | null;
              connection_generation: number | null;
            }[]
          >`update extension_jobs set status='failed',code='job_expired',lease_owner=null,lease_until=null,run_until=null,updated_at=clock_timestamp()
              where id in(select id from extension_jobs where installation_id=any(${installations.map((row) => row.id)}::uuid[]) and expires_at<=clock_timestamp() and (status='queued' or status='running' and lease_until<=clock_timestamp())
                order by expires_at,id limit 1000 for update skip locked) returning id,installation_id,generation,release_digest,trigger_kind,connection_id,connection_generation`;
          for (const job of expired) {
            await tx`update extension_attempts set status='failed',code='job_expired',finished_at=clock_timestamp()
              where job_id=${job.id} and finished_at is null`;
            const installation = current.get(job.installation_id);
            // A tool call that outlived its caller's deadline says nothing about the extension.
            if (installation && job.trigger_kind !== 'tool')
              await failInstallation(tx, installation, job, 'job_expired');
          }
          const jobs =
            await tx`delete from extension_jobs where id in(select id from extension_jobs where status in ('succeeded','failed','cancelled')
              and updated_at<clock_timestamp()-interval '30 days' order by updated_at,id limit 1000 for update skip locked) returning id`;
          const receipts =
            await tx`with expired as (select workspace_id,binding_id,delivery_hash from webhook_receipts
              where created_at<clock_timestamp()-interval '7 days' order by created_at,binding_id,delivery_hash limit 10000 for update skip locked)
            delete from webhook_receipts r using expired e where r.workspace_id=e.workspace_id and r.binding_id=e.binding_id and r.delivery_hash=e.delivery_hash returning r.binding_id`;
          const bindings =
            await tx`delete from webhook_bindings where id in(select b.id from webhook_bindings b
              where b.state='retired' and b.updated_at<clock_timestamp()-interval '30 days'
              and not exists(select 1 from webhook_receipts r where r.binding_id=b.id)
              order by b.updated_at,b.id limit 1000 for update skip locked) returning id`;
          return jobs.length + receipts.length + bindings.length;
        });
        pruned += await this.pruneChanges(workspace, deadline);
      } catch {
        failed++;
      }
    }
    return { queued, blocked, pruned, failed };
  }
}
