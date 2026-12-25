import { JOB_PAGE_LINK_OPERATION, jobPageLinkRequestSchema } from '@retainer/shared';
import { z } from 'zod';
import type { Sql } from '../db/client.js';
import { isUuid } from '../db/ids.js';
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
  JobAdmission,
  JobEffect,
  JobLease,
  JobView,
} from '../job-runtime/types.js';
import {
  type AuthorizeRecords,
  issuePageLink,
  type PagesScope,
  sharedPageLink,
} from '../pages/service.js';
import { followMerges } from '../records/participant-matches.js';
import { getSchema } from '../schema/compiled.js';
import type { JobActionGuard } from './action-broker.js';

/** Another attempt settled the same intent first, so this one's link is rolled back. */
class SettledElsewhere extends Error {}

const refused = () =>
  forbidden(
    'the plan may not read a record this page link is about, or the record is gone: grant records.get on its object and pass a live record',
  );

/** The job's plan name and what it is granted now. The final gate still runs under the job's lock. */
async function currentAdmission(tx: Tx, lease: JobLease) {
  const [job] = await tx<
    (Pick<JobView, 'id' | 'plan_id' | 'version_id' | 'authority'> & { name: string })[]
  >`select j.id, j.plan_id, j.version_id, j.authority, v.name from jobs j
    join job_plan_versions v on v.workspace_id=j.workspace_id and v.id=j.version_id
    where j.workspace_id=${lease.workspaceId} and j.id=${lease.jobId}`;
  if (!job) throw staleLease();
  return { name: job.name, admission: await checkLiveAuthority(tx, lease.workspaceId, job) };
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
  admission: JobAdmission,
  { lock }: { lock: boolean },
): AuthorizeRecords {
  return async (named) => {
    const current = new Map(
      (await followMerges(tx, lease.workspaceId, named.map(({ id }) => id).filter(isUuid))).map(
        (record) => [record.start_id, record.id],
      ),
    );
    const authorized = new Map(
      named.map(({ id }) => {
        const survivor = current.get(id.toLowerCase());
        if (!survivor) throw refused();
        return [id, survivor];
      }),
    );
    const ids = [...new Set(authorized.values())];
    const family = lock ? await lockFamilyWriteScope(tx, lease, ids) : await familyScope(tx, lease);
    if (family) {
      for (const { id, isRecipient } of named)
        requireFamilyRecord(family, authorized.get(id) ?? id, isRecipient);
      await restrictFamily(tx, family);
    }
    const live = await tx<{ object_type_id: string }[]>`select object_type_id from records
      where workspace_id=${lease.workspaceId} and id=any(${ids}::uuid[]) and deleted_at is null`;
    if (live.length !== ids.length) throw refused();
    for (const objectTypeId of new Set(live.map((record) => record.object_type_id)))
      await checkOperation(tx, lease.workspaceId, admission, {
        kind: 'record_read',
        operation: 'records.get',
        objectTypeId,
      }).catch((error) => {
        throw error instanceof AppError ? refused() : error;
      });
    return authorized;
  };
}

/** Links to approved pages, for sandbox code and the agent alike. Making one sends nothing. */
export function jobPageLinks(sql: Sql, origin: string) {
  const link = async (
    lease: JobLease,
    request: JobEffect,
    guard?: JobActionGuard,
  ): Promise<JobAction> => {
    if (request.operation !== JOB_PAGE_LINK_OPERATION)
      throw new AppError(422, 'invalid_operation', 'unknown page operation');
    const input = jobPageLinkRequestSchema.parse(request.input);
    const action: JobActionRequest = {
      intent: request.intent,
      operation: {
        kind: 'page_link',
        operation: JOB_PAGE_LINK_OPERATION,
        page: input.page,
        ...(request.capability && { capability: request.capability }),
      },
      input: request.input,
    };
    return inWorkspace(sql, lease.workspaceId, async (tx) => {
      await lockJobAdmission(tx, lease);
      // Before the page is looked up, so a page outside the plan is refused the same way whatever it is.
      const { name, admission: live } = await currentAdmission(tx, lease);
      const admission = await checkOperation(tx, lease.workspaceId, live, action.operation);
      const scope: PagesScope = {
        tx,
        caller: {
          workspaceId: lease.workspaceId,
          actor: { type: 'agent', id: lease.jobId, name },
          scopes: ['write'],
        },
        schema: await getSchema(tx, lease.workspaceId),
      };
      // The ledger keeps only the link's ID: its address is read again each time, never stored.
      const withAddress = (settled: JobAction, shared: { url: string; data: unknown }) => ({
        ...settled,
        result: z.json().parse(shared),
      });
      if (await hasRecordAction(tx, lease, action)) {
        const settled = await reserveJobAction(tx, lease, action);
        await guard?.(tx);
        if (settled.status !== 'done') return settled;
        const { id } = z.object({ id: z.uuid() }).parse(settled.result);
        const check = recordCheck(tx, lease, admission, { lock: false });
        return withAddress(settled, await sharedPageLink(scope, id, origin, check));
      }
      const check = recordCheck(tx, lease, admission, { lock: true });
      const shared = await issuePageLink(scope, input.page, input, origin, check);
      const reserved = await reserveJobAction(tx, lease, action);
      await guard?.(tx);
      const admitted = await submitJobAction(tx, lease, reserved.id);
      if (!admitted.dispatchGranted || !admitted.dispatch_nonce) throw new SettledElsewhere();
      return withAddress(
        await resolveJobAction(tx, lease.workspaceId, admitted.id, admitted.dispatch_nonce, {
          status: 'done',
          result: { id: shared.id },
        }),
        shared,
      );
    });
  };
  return async (lease: JobLease, request: JobEffect, guard?: JobActionGuard) => {
    try {
      return await link(lease, request, guard);
    } catch (error) {
      if (!(error instanceof SettledElsewhere)) throw error;
      return link(lease, request, guard);
    }
  };
}
