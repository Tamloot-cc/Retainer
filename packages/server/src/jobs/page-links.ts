import {
  JOB_PAGE_LINK_OPERATION,
  type JobEffectRequest,
  jobPageLinkRequestSchema,
} from '@retainer/shared';
import { z } from 'zod';
import type { Sql } from '../db/client.js';
import { inWorkspace, type Tx } from '../db/tx.js';
import { AppError, forbidden } from '../errors.js';
import {
  hasRecordAction,
  reserveJobAction,
  resolveJobAction,
  submitJobAction,
} from '../job-runtime/actions.js';
import { checkLiveAuthority, checkOperation, lockJobAdmission } from '../job-runtime/authority.js';
import {
  familyScope,
  lockFamilyWriteScope,
  requireFamilyRecord,
  restrictFamily,
} from '../job-runtime/family-fence.js';
import { staleLease } from '../job-runtime/state.js';
import type {
  JobAction,
  JobActionRequest,
  JobAuthority,
  JobLease,
  JobOperation,
  JobView,
} from '../job-runtime/types.js';
import {
  type AuthorizeRecords,
  issuePageLink,
  type PagesScope,
  sharedPageLink,
} from '../pages/service.js';
import { resolveRecordId } from '../records/write.js';
import { getSchema } from '../schema/compiled.js';
import type { JobActionGuard } from './action-broker.js';

/** Another attempt settled the same intent first, so this one's link is rolled back. */
class SettledElsewhere extends Error {}

const refused = () =>
  forbidden(
    'the plan may not read a record this page link is about, or the record is gone: grant records.get on its object and pass a live record',
  );

/** The job as it is granted now. The final gate still runs under the job's lock. */
async function currentAuthority(tx: Tx, lease: JobLease, operation: JobOperation) {
  const [job] = await tx<Pick<JobView, 'id' | 'plan_id' | 'version_id' | 'authority'>[]>`
    select id, plan_id, version_id, authority from jobs
    where workspace_id=${lease.workspaceId} and id=${lease.jobId}`;
  if (!job) throw staleLease();
  const { authority } = await checkOperation(
    tx,
    lease.workspaceId,
    await checkLiveAuthority(tx, lease.workspaceId, job),
    operation,
  );
  return authority;
}

/**
 * A page shows records to its visitor, so the plan must be allowed to read each
 * one, and a fenced job's records must be in its family now. `lock` keeps the
 * family still while a new link reads the records. A link made earlier shows
 * only what it was made with, so it needs no lock.
 */
function recordCheck(
  tx: Tx,
  lease: JobLease,
  authority: JobAuthority,
  { lock }: { lock: boolean },
): AuthorizeRecords {
  return async (named) => {
    const records = await Promise.all(
      named.map(async ({ id, isRecipient }) => ({
        id: await resolveRecordId(tx, lease.workspaceId, id).catch((error) => {
          throw error instanceof AppError ? refused() : error;
        }),
        isRecipient,
      })),
    );
    const ids = [...new Set(records.map(({ id }) => id))];
    const family = lock ? await lockFamilyWriteScope(tx, lease, ids) : await familyScope(tx, lease);
    if (family) {
      for (const { id, isRecipient } of records) requireFamilyRecord(family, id, isRecipient);
      await restrictFamily(tx, family);
    }
    const readable = authority.records.flatMap((grant) =>
      grant.operation === 'records.get' ? [grant.objectTypeId] : [],
    );
    const rows = await tx`select 1 from records where workspace_id=${lease.workspaceId}
      and id=any(${ids}::uuid[]) and deleted_at is null and object_type_id=any(${readable}::uuid[])`;
    if (rows.length !== ids.length) throw refused();
  };
}

/** Links to approved pages, for sandbox code and the agent alike. Making one sends nothing. */
export function jobPageLinks(sql: Sql, origin: string) {
  const link = async (
    lease: JobLease,
    request: JobEffectRequest,
    guard?: JobActionGuard,
  ): Promise<JobAction> => {
    if (request.operation !== JOB_PAGE_LINK_OPERATION)
      throw new AppError(422, 'invalid_operation', 'unknown page operation');
    const input = jobPageLinkRequestSchema.parse(request.input);
    const action: JobActionRequest = {
      intent: request.intent,
      operation: { kind: 'page_link', operation: JOB_PAGE_LINK_OPERATION, page: input.page },
      input: z.json().parse(input),
    };
    return inWorkspace(sql, lease.workspaceId, async (tx) => {
      await lockJobAdmission(tx, lease);
      const [plan] = await tx<{ name: string }[]>`select v.name from jobs j
        join job_plan_versions v on v.workspace_id=j.workspace_id and v.id=j.version_id
        where j.workspace_id=${lease.workspaceId} and j.id=${lease.jobId}`;
      const scope: PagesScope = {
        tx,
        caller: {
          workspaceId: lease.workspaceId,
          actor: { type: 'agent', id: lease.jobId, ...(plan ? { name: plan.name } : {}) },
          scopes: ['write'],
        },
        schema: await getSchema(tx, lease.workspaceId),
      };
      // Before the page is looked up, so a page outside the plan is refused the same way whatever it is.
      const authority = await currentAuthority(tx, lease, action.operation);
      // The ledger keeps only the link's ID: its address is read again each time, never stored.
      const withAddress = async (settled: JobAction): Promise<JobAction> => {
        if (settled.status !== 'done') return settled;
        const { id } = z.object({ id: z.uuid() }).parse(settled.result);
        return {
          ...settled,
          result: z
            .json()
            .parse(
              await sharedPageLink(
                scope,
                id,
                origin,
                recordCheck(tx, lease, authority, { lock: false }),
              ),
            ),
        };
      };
      if (await hasRecordAction(tx, lease, action)) {
        const settled = await reserveJobAction(tx, lease, action);
        await guard?.(tx);
        return withAddress(settled);
      }
      const id = await issuePageLink(
        scope,
        input.page,
        input,
        recordCheck(tx, lease, authority, { lock: true }),
      );
      const reserved = await reserveJobAction(tx, lease, action);
      await guard?.(tx);
      const admitted = await submitJobAction(tx, lease, reserved.id);
      if (!admitted.dispatchGranted || !admitted.dispatch_nonce) throw new SettledElsewhere();
      return withAddress(
        await resolveJobAction(tx, lease.workspaceId, admitted.id, admitted.dispatch_nonce, {
          status: 'done',
          result: { id },
        }),
      );
    });
  };
  return async (lease: JobLease, request: JobEffectRequest, guard?: JobActionGuard) => {
    try {
      return await link(lease, request, guard);
    } catch (error) {
      if (!(error instanceof SettledElsewhere)) throw error;
      return link(lease, request, guard);
    }
  };
}
