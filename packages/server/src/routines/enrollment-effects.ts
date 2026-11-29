import type { RoutineEffectRequest } from '@retainer/shared';
import { z } from 'zod';
import { jsonValue, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import {
  closeEnrollmentQuestion,
  type EnrollmentRow,
  endEnrollment,
  enrollmentTimer,
  logEnrollmentRun,
  setEnrollmentWake,
} from '../routine-runtime/enrollments.js';
import { stableJson } from '../stable-json.js';

const enrollmentEffects = {
  'enrollment.save': z.strictObject({ state: z.json() }),
  'enrollment.note': z.strictObject({ text: z.string().trim().min(1).max(500) }),
  'enrollment.wake': z.strictObject({
    at: z.iso.datetime({ offset: true }),
    reason: z.string().trim().min(1).max(500),
  }),
  'enrollment.ask': z.strictObject({
    question: z.string().trim().min(1).max(2000),
    options: z.array(z.string().trim().min(1).max(500)).max(5).optional(),
    wakeAt: z.iso.datetime({ offset: true }).optional(),
  }),
  'enrollment.finish': z.strictObject({ outcome: z.string().trim().min(1).max(2000) }),
};

export function isEnrollmentEffect(operation: string): operation is keyof typeof enrollmentEffects {
  return Object.hasOwn(enrollmentEffects, operation);
}

function enrollmentState(args: unknown) {
  const { state } = enrollmentEffects['enrollment.save'].parse(args);
  if (Buffer.byteLength(stableJson(state)) > 16_384)
    throw new AppError(413, 'quota_exceeded', 'enrollment state exceeds 16 KiB');
  return state;
}

export function validateEnrollmentEffect(operation: keyof typeof enrollmentEffects, args: unknown) {
  if (operation === 'enrollment.save') enrollmentState(args);
  else enrollmentEffects[operation].parse(args);
}

export async function performEnrollmentEffect(
  tx: Tx,
  workspace: string,
  row: EnrollmentRow,
  runId: string,
  request: RoutineEffectRequest,
) {
  let next: Date | null = null;
  let ending: 'wake' | 'ask' | 'finish';
  switch (request.operation) {
    case 'enrollment.save': {
      const state = enrollmentState(request.args);
      await tx`update routine_enrollments set state=${tx.json(jsonValue(state))} where id=${row.id}`;
      return;
    }
    case 'enrollment.note': {
      const { text } = enrollmentEffects[request.operation].parse(request.args);
      await tx`update routine_runs set enrollment_note=${text} where id=${runId}`;
      return;
    }
    case 'enrollment.wake': {
      const { at, reason } = enrollmentEffects[request.operation].parse(request.args);
      ending = 'wake';
      next = await setEnrollmentWake(tx, row, enrollmentTimer(row, 0, at), {
        kind: 'enrollment',
        reason: 'timer',
        timerReason: reason,
      });
      break;
    }
    case 'enrollment.ask': {
      const { question, options, wakeAt } = enrollmentEffects[request.operation].parse(
        request.args,
      );
      ending = 'ask';
      await closeEnrollmentQuestion(tx, row.id);
      await tx`insert into agent_requests(workspace_id,enrollment_id,record_id,recipient,question,options)
        values(${workspace},${row.id},${row.record_id},${tx.json(jsonValue(row.started_by))},${question},
          ${options ? tx.json(options) : null})`;
      await tx`update routine_enrollments set status='asking' where id=${row.id}`;
      next = await setEnrollmentWake(tx, row, enrollmentTimer(row, 3 * 86_400_000, wakeAt), {
        kind: 'enrollment',
        reason: 'timer',
      });
      break;
    }
    case 'enrollment.finish': {
      const { outcome } = enrollmentEffects[request.operation].parse(request.args);
      ending = 'finish';
      await endEnrollment(tx, row.id, 'finished', null, outcome);
      break;
    }
    default:
      throw new AppError(400, 'invalid_request', 'unknown enrollment effect');
  }
  await tx`update routine_runs set enrollment_ended=${ending} where id=${runId}`;
  await tx`update routine_enrollments set misses=0 where id=${row.id}`;
  await logEnrollmentRun(tx, runId, row.id, ending, next);
}

export async function countEnrollmentTool(tx: Tx, row: EnrollmentRow, name: string) {
  if (!Object.hasOwn(row.limits.tools, name)) return;
  const limit = row.limits.tools[name];
  if (!limit) return;
  const prior = row.tool_counts[name];
  const now = new Date();
  if (limit.max !== undefined && (prior?.count ?? 0) >= limit.max)
    throw new AppError(409, 'limit_reached', `"${name}" reached its enrollment limit`);
  if (
    limit.gapHours !== undefined &&
    prior &&
    now.getTime() - Date.parse(prior.lastAt) < limit.gapHours * 3_600_000
  )
    throw new AppError(409, 'too_soon', `"${name}" was called too recently`);
  const count = { count: (prior?.count ?? 0) + 1, lastAt: now.toISOString() };
  await tx`update routine_enrollments set tool_counts=tool_counts || ${tx.json(jsonValue({ [name]: count }))}
    where id=${row.id}`;
}
