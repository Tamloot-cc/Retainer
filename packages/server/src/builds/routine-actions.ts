import { enrollmentStartSchema } from '@retainer/shared';
import { z } from 'zod';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { admitStaff } from '../db/platform-admin.js';
import { inWorkspace, jsonValue, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { lockPerson } from '../memory/profiles.js';
import type { Routines } from '../routines/service.js';
import { type BuildSurface, prepareAccess, requireKeyRead, reviewScope } from './service.js';

export const prepareRunSchema = z.strictObject({
  routineId: z.uuid(),
  recordIds: z.array(z.uuid()).min(1).max(50),
});
export const prepareEnrollmentSchema = enrollmentStartSchema.extend({ routineId: z.uuid() });
export const prepareRoutineActionSchema = z.discriminatedUnion('kind', [
  prepareRunSchema.extend({ kind: z.literal('run') }),
  prepareEnrollmentSchema.extend({ kind: z.literal('enrollment') }),
]);

type Input = z.infer<typeof prepareRoutineActionSchema>;
type Preview =
  | ({ kind: 'run' } & Awaited<ReturnType<Routines['prepareRunInTransaction']>>)
  | ({ kind: 'enrollment' } & Awaited<ReturnType<Routines['enrollments']['prepareInTransaction']>>);
type Receipt = { runs: string[] } | { enrollments: string[] };
type ActionRow = {
  preview: Preview;
  receipt: Receipt | null;
  expired: boolean;
};

const missing = () => notFound('routine action');

export class RoutineActions {
  constructor(
    private readonly sql: Sql,
    private readonly routines: Routines,
    private readonly accounts: boolean,
    private readonly publicOrigin?: string,
  ) {}

  async prepare(caller: Caller, surface: BuildSurface, input: Input) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      const access = await prepareAccess(tx, caller, surface, this.accounts);
      const scope = this.accounts ? access.reviewScope : 'key-link';
      const preview: Preview =
        input.kind === 'run'
          ? {
              kind: input.kind,
              ...(await this.routines.prepareRunInTransaction(
                tx,
                caller,
                input.routineId,
                input.recordIds,
              )),
            }
          : {
              kind: input.kind,
              ...(await this.routines.enrollments.prepareInTransaction(
                tx,
                caller,
                input.routineId,
                input,
              )),
            };
      await prepareAccess(tx, caller, surface, this.accounts);
      const binding = caller.agent;
      const [created] = await tx`
        insert into routine_actions(id,workspace_id,review_scope,preview,expires_at)
        select ${preview.actionId}::uuid,${caller.workspaceId}::uuid,${scope},
          ${tx.json(jsonValue(preview))},${preview.expiresAt}::timestamptz
        where ${
          binding
            ? tx`exists (select 1 from agent_turns where id=${binding.turnId} and deadline>clock_timestamp())`
            : tx`true`
        }
        returning id`;
      if (!created) throw new AppError(409, 'turn_cancelled', 'The chat turn has ended');
      const previewPath = `/app${caller.staff ? '/staff' : ''}/routine-actions/${caller.workspaceId}/${preview.actionId}`;
      return {
        ...preview,
        previewPath,
        ...(this.publicOrigin ? { previewUrl: new URL(previewPath, this.publicOrigin).href } : {}),
        ...(scope === 'key-link'
          ? {
              reviewAccess:
                'Anyone with this link and a user browser key in this workspace can review it.',
            }
          : {}),
      };
    });
  }

  private async load(tx: Tx, scope: string, id: string, lock = false) {
    const [row] = await tx<ActionRow[]>`
      select preview, expires_at<=clock_timestamp() as expired, receipt
      from routine_actions where id=${id} and review_scope=${scope}
      and (receipt_expires_at is null or receipt_expires_at>clock_timestamp())
      ${lock ? tx`for update` : tx``}`;
    if (!row) throw missing();
    return row;
  }

  private async visibleReceipt(tx: Tx, receipt: Receipt): Promise<Receipt> {
    if ('runs' in receipt) {
      const rows = await tx<
        { id: string }[]
      >`select id from routine_runs where id=any(${receipt.runs}::uuid[])`;
      if (rows.length !== receipt.runs.length) throw missing();
    } else {
      const rows = await tx<
        { id: string }[]
      >`select id from routine_enrollments where id=any(${receipt.enrollments}::uuid[])`;
      if (rows.length !== receipt.enrollments.length) throw missing();
    }
    return receipt;
  }

  private reviewerScope(caller: Caller, browser: boolean) {
    if (caller.actor.type !== 'user') throw missing();
    const scope = reviewScope(caller, this.accounts, browser, 'routine action');
    return this.accounts ? scope : 'key-link';
  }

  private async recheckReviewer(tx: Tx, caller: Caller) {
    if (caller.staff) await admitStaff(tx, caller, false);
    else if (this.accounts) await lockPerson(tx, caller);
    else await requireKeyRead(tx, caller);
  }

  review(caller: Caller, id: string, browser: boolean, runtimeAvailable: boolean) {
    const scope = this.reviewerScope(caller, browser);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const action = await this.load(tx, scope, id);
      await this.recheckReviewer(tx, caller);
      const admitsManualWork = this.routines.admitsManualWork(caller.workspaceId);
      return {
        ...action.preview,
        status: action.receipt ? 'confirmed' : action.expired ? 'expired' : 'pending',
        receipt: action.receipt && (await this.visibleReceipt(tx, action.receipt)),
        reviewer: caller.actor.name ?? caller.actor.id,
        ...(!admitsManualWork && { manualWorkMovedToJobs: true as const }),
        ...(!runtimeAvailable && { runtimeUnavailable: true as const }),
        canConfirm:
          !action.expired &&
          !action.receipt &&
          runtimeAvailable &&
          admitsManualWork &&
          caller.actor.type === 'user' &&
          caller.scopes.some((scope) => scope === 'write' || scope === 'admin'),
      };
    });
  }

  async confirm(caller: Caller, id: string, browser: boolean) {
    const scope = this.reviewerScope(caller, browser);
    const result = await inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      await admitStaff(tx, caller);
      const action = await this.load(tx, scope, id, true);
      if (action.receipt) {
        await this.recheckReviewer(tx, caller);
        return { receipt: await this.visibleReceipt(tx, action.receipt), queued: false };
      }
      if (!caller.scopes.some((scope) => scope === 'write' || scope === 'admin'))
        throw forbidden('Confirming a routine action needs write access');
      if (action.expired) throw new AppError(410, 'action_expired', 'Prepare a new routine action');
      const { preview } = action;
      const recordIds = preview.records.map(({ id }) => id);
      const receipt =
        preview.kind === 'run'
          ? await this.routines.runManualInTransaction(
              tx,
              caller,
              preview.routineId,
              recordIds,
              preview.versionId,
              true,
            )
          : await this.routines.enrollments.startInTransaction(
              tx,
              caller,
              preview.routineId,
              {
                recordIds,
                input: preview.input,
                expectedVersionId: preview.versionId,
              },
              true,
            );
      const [saved] = await tx`
        update routine_actions set receipt=${tx.json(receipt)},
          receipt_expires_at=clock_timestamp()+interval '24 hours'
        where id=${id} and expires_at>clock_timestamp() returning id`;
      if (!saved) throw new AppError(410, 'action_expired', 'Prepare a new routine action');
      return { receipt, queued: true };
    });
    if (result.queued) await this.routines.wakeAction();
    return result.receipt;
  }
}
