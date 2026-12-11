import {
  type EnrollmentDetail,
  type EnrollmentInput,
  type EnrollmentLogLine,
  type EnrollmentView,
  enrollmentLimitsSchema,
  type RoutineManifest,
  type ToolContract,
} from '@retainer/shared';
import type { Caller } from '../caller.js';
import { recheckCliDataWrite } from '../db/cli.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, jsonValue, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import { admitCaller } from '../extension-runtime/admission.js';
import { validateInput } from '../extension-runtime/queue.js';
import { calendarOwnerTool } from '../extensions/tools.js';
import {
  claimIdempotencyKey,
  hasIdempotentResult,
  requestHash,
  storeIdempotentResult,
} from '../idempotency.js';
import { mapFilter } from '../records/plan-data.js';
import { matchingRecords } from '../records/query.js';
import { stopEnrollments } from '../routine-runtime/enrollment-lifecycle.js';
import {
  checkEnrollmentJson,
  DAY,
  type EnrollmentRow,
  endEnrollment,
  liveEnrollment,
  lockEnrollment,
  setEnrollmentWake,
  wakeableEnrollment,
} from '../routine-runtime/enrollments.js';
import { getSchema } from '../schema/compiled.js';
import { checkActionConnections, checkActionWrite } from './action-access.js';
import type { CalendarOwner } from './calendar-owner.js';
import type { RoutineConfig } from './capabilities.js';
import { objectFor } from './manifest.js';
import { requireManualRoutineAdmission } from './manual-admission.js';
import { hourlyAllowance, queueRun } from './runs.js';

const START = { kind: 'enrollment', reason: 'start' } as const;
const CAP = 500;
const startOperation = (caller: Caller) =>
  `routine.enrollment:${caller.actor.type}:${caller.actor.id}`;

type StartInput = {
  recordIds: string[];
  input: EnrollmentInput;
  expectedVersionId?: string | undefined;
};
type ActiveVersion = {
  id: string;
  number: number;
  name: string;
  summary: string;
  manifest: RoutineManifest;
  tool_contracts: Record<string, ToolContract>;
  account_owner: CalendarOwner | null;
  source_id: string;
};

export function checkEnrollmentInput(
  when: Extract<RoutineManifest['when'], { kind: 'enrollment' }>,
  input: EnrollmentInput,
) {
  checkEnrollmentJson(input, 'input');
  if (when.input) validateInput(when.input, input);
}

function personWrite(caller: Caller) {
  if (
    caller.actor.type !== 'user' ||
    caller.agent ||
    caller.run ||
    caller.routine ||
    caller.installation
  )
    throw forbidden('this action needs a person');
  if (!caller.scopes.includes('write') && !caller.scopes.includes('admin'))
    throw forbidden('this action needs write access');
}

function read(caller: Caller) {
  if (caller.run || caller.routine || caller.installation)
    throw forbidden('extensions and routines cannot access enrollments');
}

async function checkStart(
  tx: Tx,
  workspace: string,
  routineId: string,
  ids: string[],
  input: StartInput,
  lock: boolean,
) {
  // Do not resolve a merged ID: a start for a record that lost the race is refused.
  if (lock) await tx`select id from records where id=any(${ids}::uuid[]) order by id for update`;
  const [routine] = await tx<{ active_version_id: string | null; status: string }[]>`
    select active_version_id,status from routines where id=${routineId} ${lock ? tx`for no key update` : tx``}`;
  if (!routine?.active_version_id) throw notFound('approved routine');
  if (input.expectedVersionId && routine.active_version_id !== input.expectedVersionId)
    throw new AppError(
      409,
      'routine_version_changed',
      'The approved version changed. Ask the agent to prepare the start again.',
    );
  if (routine.status !== 'active')
    throw new AppError(409, 'routine_paused', 'the routine is not active');
  const [version] = await tx<ActiveVersion[]>`
    select v.id,v.number,coalesce(v.name,r.name) as name,v.summary,v.tool_contracts,v.account_owner,v.source_id,s.manifest
    from routine_versions v join routine_sources s on s.id=v.source_id join routines r on r.id=v.routine_id
    where v.id=${routine.active_version_id}`;
  const when = version?.manifest.when;
  if (!version || when?.kind !== 'enrollment')
    throw new AppError(409, 'not_enrollment', 'this routine does not take enrollments');
  checkEnrollmentInput(when, input.input);
  const schema = await getSchema(tx, workspace);
  const object = objectFor(schema, when.object);
  if (!object) throw new AppError(409, 'check_failed', 'the routine object no longer exists');
  const condition = version.manifest.if;
  let eligible: ReturnType<typeof matchingRecords>;
  try {
    const filter = condition ? mapFilter(object, condition, 'name') : undefined;
    eligible = matchingRecords(tx, workspace, schema, object, { filter }, 'source');
  } catch (error) {
    if (!condition || !(error instanceof AppError)) throw error;
    throw new AppError(
      409,
      'check_failed',
      'Update and approve a routine version with a valid enrollment condition before starting more records.',
      { condition: error.message },
    );
  }
  const matches = await tx<{ id: string; label: string | null }[]>`
    select r.id,r.label from records r where r.id=any(${ids}::uuid[]) and r.merged_into_id is null
      and ${eligible}`;
  const labels = new Map(matches.map((row) => [row.id, row.label]));
  const missing = ids.find((id) => !labels.has(id));
  if (missing)
    throw new AppError(
      422,
      'record_ineligible',
      `Record ${missing} must be a live ${object.name} that matches the routine's condition.`,
      { recordId: missing },
    );
  const [live] = await tx<{ count: number; duplicate: string | null }[]>`
    select count(*)::int as count,min(record_id::text) filter (where record_id=any(${ids}::uuid[])) as duplicate
    from routine_enrollments where routine_id=${routineId} and status ${liveEnrollment(tx)}`;
  if (live?.duplicate)
    throw new AppError(
      409,
      'already_enrolled',
      `Record ${live.duplicate} already has a live enrollment.`,
      { recordId: live.duplicate },
    );
  if ((live?.count ?? 0) + ids.length > CAP)
    throw new AppError(409, 'enrollment_cap', `A routine can have up to ${CAP} live enrollments.`);
  return {
    version,
    when,
    records: ids.map((id) => ({ id, label: labels.get(id) ?? null })),
    limits: version.manifest.limits ?? enrollmentLimitsSchema.parse({}),
  };
}

function recordIds(ids: string[]) {
  return [...new Set(ids.map((id) => id.toLowerCase()))];
}

async function lockEnrollmentById(tx: Tx, id: string) {
  await tx`select r.id from routines r join routine_enrollments e on e.routine_id=r.id
    where e.id=${id} for no key update of r`;
  const row = await lockEnrollment(tx, id);
  if (!row) throw notFound('enrollment');
  return row;
}

type ListingRow = EnrollmentRow & {
  label: string | null;
  routine_name: string;
  last_log: EnrollmentLogLine | null;
};

function present(row: ListingRow): EnrollmentView {
  return {
    id: row.id,
    routineId: row.routine_id,
    routineName: row.routine_name,
    record: { id: row.record_id, label: row.label },
    status: row.status,
    nextWake:
      row.wake_at && row.wake
        ? {
            at: row.wake_at.toISOString(),
            reason: row.wake.reason,
            ...(row.wake.timerReason ? { detail: row.wake.timerReason } : {}),
          }
        : null,
    expiresAt: row.expires_at.toISOString(),
    startedAt: row.created_at.toISOString(),
    startedBy: row.started_by,
    runCount: row.run_count,
    lastLog: row.last_log,
    outcome: row.outcome,
    code: row.code,
  };
}

const listing = (tx: Tx) => tx`
  select e.*,r.label,rt.name as routine_name,
    (select jsonb_build_object('at',l.at,'reason',l.reason,'note',l.note,'ended',l.ended)
      from routine_enrollment_log l where l.enrollment_id=e.id order by l.at desc,l.run_id desc limit 1) as last_log
  from routine_enrollments e join routines rt on rt.id=e.routine_id
  left join records r on r.id=e.record_id`;

export class Enrollments {
  constructor(
    private readonly sql: Sql,
    private readonly config: RoutineConfig,
  ) {}

  private tx<T>(caller: Caller, fn: (tx: Tx) => Promise<T>, write = false) {
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockSchemaShared(tx, caller.workspaceId);
      await admitCaller(tx, caller, write);
      return fn(tx);
    });
  }

  async prepareInTransaction(tx: Tx, caller: Caller, routineId: string, input: StartInput) {
    requireManualRoutineAdmission(this.config, caller.workspaceId);
    const { version, when, records, limits } = await checkStart(
      tx,
      caller.workspaceId,
      routineId,
      recordIds(input.recordIds),
      input,
      false,
    );
    return {
      actionId: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + DAY).toISOString(),
      routineId,
      versionId: version.id,
      versionNumber: version.number,
      name: when.label ?? version.name,
      summary: version.summary,
      records,
      input: input.input,
      inputFields: Object.entries(when.input?.properties ?? {}).map(([key, property]) => ({
        key,
        ...(property.description ? { description: property.description } : {}),
      })),
      limits,
      tools: Object.entries(version.tool_contracts).map(([name, tool]) => ({
        name,
        effect: tool.effect,
        connection: tool.connection,
        ...(version.account_owner && calendarOwnerTool(tool)
          ? { accountOwner: { id: version.account_owner.id, name: version.account_owner.name } }
          : {}),
      })),
    };
  }

  async start(caller: Caller, routineId: string, input: StartInput, key?: string) {
    if (!caller.cli) personWrite(caller);
    const result = await this.tx(
      caller,
      async (tx) => {
        const ids = recordIds(input.recordIds);
        const claim =
          key === undefined
            ? undefined
            : await claimIdempotencyKey(
                tx,
                caller,
                startOperation(caller),
                key,
                requestHash({
                  routineId,
                  recordIds: ids.toSorted(),
                  input: input.input,
                  expectedVersionId: input.expectedVersionId ?? null,
                }),
              );
        if (claim?.kind === 'replay') {
          await recheckCliDataWrite(tx, caller.workspaceId, caller.cli, 'editor', false);
          return claim.result as { enrollments: string[] };
        }
        const started = await this.startInTransaction(
          tx,
          caller,
          routineId,
          input,
          !!(caller.cli || caller.staff),
        );
        if (claim?.kind === 'new') await storeIdempotentResult(tx, claim.id, started);
        return started;
      },
      true,
    );
    if (caller.cli || caller.staff) await this.config.wake?.();
    else await this.wake(caller.workspaceId, routineId);
    return result;
  }

  async startInTransaction(
    tx: Tx,
    caller: Caller,
    routineId: string,
    input: StartInput,
    checked: boolean,
  ) {
    requireManualRoutineAdmission(this.config, caller.workspaceId);
    const ids = recordIds(input.recordIds);
    const { limits, version } = await checkStart(
      tx,
      caller.workspaceId,
      routineId,
      ids,
      input,
      true,
    );
    if (checked) {
      await checkActionConnections(
        tx,
        caller,
        this.config,
        version.tool_contracts,
        version.account_owner,
      );
      await checkActionWrite(tx, caller);
    }
    const [head] = await tx<{ position: string }[]>`
      select position::text from change_counters where workspace_id=${caller.workspaceId}`;
    const starter =
      caller.cli || caller.staff ? null : (caller.userId ?? caller.person?.id ?? null);
    const rows = await tx<{ id: string; record_id: string; wake_at: Date }[]>`
      insert into routine_enrollments(workspace_id,routine_id,record_id,input,limits,started_by,
        starter_user_id,reviewed_start_version_id,wake_at,wake,expires_at,feed_position)
      select ${caller.workspaceId},${routineId},ids.id,${tx.json(jsonValue(input.input))},${tx.json(jsonValue(limits))},
        ${tx.json(jsonValue(caller.actor))},${starter},${checked ? version.id : null},
        statement_timestamp(),${tx.json(START)},statement_timestamp()+${limits.days}*interval '24 hours',
        ${head?.position ?? '0'}::bigint from unnest(${ids}::uuid[]) ids(id) returning id,record_id,wake_at`;
    // Store the initial run against the exact reviewed version before approval can change it.
    if (checked) {
      for (const row of rows) {
        await queueRun(tx, caller.workspaceId, {
          mode: 'run',
          triggerKind: 'enrollment',
          routineId,
          enrollmentId: row.id,
          enrollmentStart: true,
          exactRecord: true,
          versionId: version.id,
          sourceId: version.source_id,
          recordId: row.record_id,
          runAt: row.wake_at,
          initiatedBy: caller.actor,
          initiatorUserId: starter,
        });
      }
    }
    return { enrollments: rows.map((row) => row.id) };
  }

  async startReceipt(caller: Caller, actionId: string) {
    read(caller);
    // The retry window can expire while the stored result still proves the card was used.
    const started = await this.tx(caller, (tx) =>
      hasIdempotentResult(tx, caller, startOperation(caller), actionId),
    );
    return { started };
  }

  private async wake(workspace: string, routineId: string) {
    // A start or answer is already committed. Maintenance can retry dispatch if this pass fails.
    const queued = await dispatchEnrollments(this.sql, workspace, routineId).catch(() => 0);
    if (queued) await this.config.wake?.();
  }

  async list(caller: Caller, target: { routineId: string } | { recordId: string }) {
    read(caller);
    return this.tx(caller, async (tx) => {
      const where =
        'routineId' in target
          ? tx`e.routine_id=${target.routineId}`
          : tx`e.record_id=${target.recordId}`;
      const rows = await tx<ListingRow[]>`${listing(tx)} where ${where}
        order by (e.status ${liveEnrollment(tx)}) desc,e.created_at desc,e.id limit 500`;
      return { enrollments: rows.map(present) };
    });
  }

  async get(caller: Caller, id: string): Promise<EnrollmentDetail> {
    read(caller);
    return this.tx(caller, async (tx) => {
      const [row] = await tx<ListingRow[]>`${listing(tx)} where e.id=${id}`;
      if (!row) throw notFound('enrollment');
      const log = await tx<
        {
          at: Date;
          reason: EnrollmentLogLine['reason'];
          note: string | null;
          ended: EnrollmentLogLine['ended'];
          wake_at: Date | null;
          run_id: string | null;
        }[]
      >`
        select l.at,l.reason,l.note,l.ended,l.wake_at,r.id as run_id from routine_enrollment_log l
        left join routine_runs r on r.id=l.run_id where l.enrollment_id=${id} order by l.at,l.run_id`;
      return {
        ...present(row),
        input: row.input,
        state: row.state,
        limits: row.limits,
        log: log.map((line) => ({
          at: line.at.toISOString(),
          reason: line.reason,
          note: line.note,
          ended: line.ended,
          nextWakeAt: line.wake_at?.toISOString() ?? null,
          runId: line.run_id,
        })),
      };
    });
  }

  async stop(caller: Caller, id: string) {
    if (!caller.cli) personWrite(caller);
    await this.tx(
      caller,
      async (tx) => {
        const row = await lockEnrollmentById(tx, id);
        await recheckCliDataWrite(tx, caller.workspaceId, caller.cli);
        await stopEnrollments(tx, [row.id], 'stopped', 'stopped');
      },
      true,
    );
    return this.get(caller, id);
  }

  async answer(
    caller: Caller,
    requestId: string,
    input: { text: string; option?: string | undefined },
  ) {
    personWrite(caller);
    const routineId = await this.tx(
      caller,
      async (tx) => {
        const [request] = await tx<
          { enrollment_id: string | null }[]
        >`select enrollment_id from agent_requests where id=${requestId}`;
        if (!request?.enrollment_id) throw notFound('agent question');
        const row = await lockEnrollmentById(tx, request.enrollment_id);
        const [question] = await tx<{ question: string; options: string[] | null }[]>`
        select question,options from agent_requests where id=${requestId} and closed_at is null`;
        if (row.status !== 'asking' || !question)
          throw new AppError(409, 'not_open', 'the question is no longer open');
        if (input.option && !question.options?.includes(input.option))
          throw new AppError(422, 'invalid_input', 'choose an option from the question');
        const answer = {
          question: question.question,
          text: input.text || input.option || '',
          option: input.option ?? null,
          by: caller.actor.id,
        };
        await tx`update agent_requests set closed_at=clock_timestamp(),answer=${tx.json(jsonValue(answer))},
        answered_by=${tx.json(jsonValue(caller.actor))} where id=${requestId}`;
        await tx`update routine_enrollments set status='active' where id=${row.id}`;
        await setEnrollmentWake(tx, row, new Date(), {
          kind: 'enrollment',
          reason: 'answer',
          answer,
        });
        return row.routine_id;
      },
      true,
    );
    await this.wake(caller.workspaceId, routineId);
    return { id: requestId, status: 'answered' };
  }
}

export async function dispatchEnrollments(sql: Sql, workspace: string, routineId: string) {
  return inWorkspace(sql, workspace, async (tx) => {
    const [routine] = await tx<
      { status: string; version_id: string | null; source_id: string | null }[]
    >`
      select r.status,v.id as version_id,v.source_id from routines r left join routine_versions v on v.id=r.active_version_id
      where r.id=${routineId} for no key update of r skip locked`;
    if (!routine) return 0;
    const expired = await tx<{ id: string }[]>`select id from routine_enrollments
      where routine_id=${routineId} and status ${liveEnrollment(tx)} and expires_at<=statement_timestamp()
      order by id for no key update`;
    await stopEnrollments(
      tx,
      expired.map((row) => row.id),
      'expired',
      'time_limit',
    );
    if (routine.status !== 'active' || !routine.version_id || !routine.source_id) return 0;

    const due = await tx<EnrollmentRow[]>`
      select e.* from routine_enrollments e where e.routine_id=${routineId} and e.status ${wakeableEnrollment(tx)}
        and e.wake_at<=statement_timestamp()
        and not exists (select 1 from routine_runs r where r.enrollment_id=e.id and r.status in ('queued','running','waiting'))
      order by e.wake_at,e.id for no key update`;
    let queued = 0;
    for (const row of due) {
      if (!row.wake || !row.wake_at) continue;
      if (row.run_count >= row.limits.runs) {
        await endEnrollment(tx, row.id, 'expired', 'run_limit');
        continue;
      }
      const start = row.wake.reason === 'start' && row.run_count === 0;
      const reviewed = start ? row.reviewed_start_version_id : null;
      if (reviewed && reviewed !== routine.version_id) {
        await stopEnrollments(tx, [row.id], 'stopped', 'reviewed_version_changed');
        continue;
      }
      if (!start && !(await hourlyAllowance(tx, routineId))) continue;
      await queueRun(tx, workspace, {
        mode: 'run',
        triggerKind: 'enrollment',
        routineId,
        enrollmentId: row.id,
        enrollmentStart: start,
        exactRecord: !!reviewed,
        versionId: routine.version_id,
        sourceId: routine.source_id,
        recordId: row.record_id,
        runAt: row.wake_at,
        initiatedBy: row.started_by,
        initiatorUserId: row.starter_user_id,
      });
      queued++;
    }
    return queued;
  });
}
