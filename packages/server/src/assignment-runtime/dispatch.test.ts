import { expect, it } from 'vitest';
import { AppError } from '../errors.js';
import { endsRun } from './decisions.js';
import { dispatchState } from './dispatch.js';

it('distinguishes in-flight work from local rollback and external uncertainty', () => {
  const lease = { workspaceId: 'w', jobId: 'j', runId: 'r', fence: '2' };
  const granted = {
    kind: 'agent_tool',
    status: 'pending',
    dispatch_state: 'submitted',
    dispatch_run_id: 'r',
    dispatch_fence: '2',
    decision_id: 'd',
    parent_id: null,
    effect_class: 'write',
  } as const;
  expect(dispatchState(granted, lease)).toBe('in_flight');
  const next = { ...lease, fence: '3' };
  expect(dispatchState(granted, next)).toBe('retry_local');
  expect(dispatchState({ ...granted, kind: 'tool' }, next)).toBe('unknown');
  expect(dispatchState({ ...granted, kind: 'tool', status: 'unknown' }, lease)).toBe('unknown');
  expect(dispatchState({ ...granted, status: 'done' }, next)).toBe('finished');
});
it('distinguishes a refused tool from failure of the run', () => {
  for (const code of ['stale_lease', 'job_authority_lost', 'intent_conflict'])
    expect(endsRun(new AppError(409, code, code))).toBe(true);
  expect(endsRun(new AppError(404, 'not_found', 'missing record'))).toBe(false);
  expect(endsRun(new AppError(500, 'internal_error', 'failed'))).toBe(true);
  expect(endsRun(new Error('lost connection'))).toBe(true);
});
