import { createHash, randomUUID } from 'node:crypto';
import { checkJobPlan } from '@retainer/runner/job';
import { jobAnswerSchema, jobEndingSchema } from '@retainer/shared';
import { describe, expect, it, vi } from 'vitest';
import { previewJobPlan } from '../../../runner/src/job-preview.js';
import { ensureCliClient } from '../../src/accounts/cli-logins.js';
import type { Caller } from '../../src/caller.js';
import { CLI_VIA } from '../../src/db/cli.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import {
  inWorkspace,
  lockExtension,
  lockSchemaShared,
  lockWhatsAppAuthorization,
} from '../../src/db/tx.js';
import type { AppError } from '../../src/errors.js';
import {
  claimJobThread,
  reserveJobAction,
  resolveJobAction,
  submitJobAction,
} from '../../src/job-runtime/actions.js';
import { admitJob } from '../../src/job-runtime/authority.js';
import {
  captureJobTransitions as captureTransitions,
  lockJobConfiguration,
  lockJobThread,
  lockThread,
  moveJobsForRecord,
  routeJobDelivery,
  stopJobsForRecords,
} from '../../src/job-runtime/delivery.js';
import { discoverJobWorkspaces, JobEngine } from '../../src/job-runtime/engine.js';
import type {
  ClaimedJobRun,
  JobAccountBinding,
  JobActionRequest,
  JobVersion,
} from '../../src/job-runtime/types.js';
import { processJobPreview } from '../../src/jobs/previews.js';
import { Jobs, jobReviewDigest } from '../../src/jobs/service.js';
import { logEventFor } from '../../src/memory/service.js';
import { JobReads } from '../../src/reads/jobs.js';
import { createRecord, mergeRecord, withRead } from '../../src/records/service.js';
import { recordActivity } from '../../src/retrieval/activity.js';
import { getSchema } from '../../src/schema/compiled.js';
import { routeJobGmailMessage } from '../../src/sources/job-gmail.js';
import { applyTemplate } from '../../src/templates/apply.js';
import { holdLock, lockWaiters, useTestDatabase } from '../helpers/db.js';

/** Only an agent's trigger has its filter checked as the change is captured. */
type Capture = Parameters<typeof captureTransitions>;
const captureJobTransitions = (tx: Capture[0], workspaceId: Capture[1], changes: Capture[2]) =>
  captureTransitions(tx, workspaceId, changes, async () => true);

const db = useTestDatabase();
const report = {
  ending: { kind: 'finish' as const, outcome: 'done' },
  notes: { retained: true },
  log: 'finished',
  changed: true,
};
const validInput = {
  type: 'object' as const,
  additionalProperties: false as const,
  properties: {},
};

async function cliLogin(person: Caller, role: 'admin' | 'editor') {
  await ensureCliClient(db.owner, 'https://fixture.invalid');
  const userId = required(person.userId);
  const userName = required(person.person).name;
  const [login] = await db.owner<{ id: string }[]>`
    insert into cli_logins(user_id,machine_name) values(${userId},'Jobs fixture') returning id`;
  const loginId = required(login).id;
  const cli = { userId, loginId, role, userName };
  const decision: Caller = {
    ...person,
    cli,
    actor: { type: 'user', id: userId, name: userName, via: CLI_VIA },
    person: { id: userId, name: userName, check: { kind: 'cli', userId, loginId } },
  };
  const { userId: _userId, ...asLogin } = decision;
  const read: Caller = {
    ...asLogin,
    actor: { type: 'agent', id: `cli:${loginId}` },
    scopes: ['read'],
  };
  async function elevate() {
    const [row] = await db.owner<{ id: string }[]>`
      insert into cli_approvals(login_id,kind,workspace_id,action,action_hash,status,expires_at,decided_by,decided_at)
      values(${loginId},'elevation',${person.workspaceId},'{}','fixture','approved',
        clock_timestamp()+interval '1 hour',${userId},clock_timestamp()) returning id`;
    return required(row).id;
  }
  return { decision, read, write: { ...read, scopes: ['read', 'write'] } as Caller, elevate };
}

const setRole = (f: Fixture, role: 'admin' | 'viewer') =>
  inWorkspace(f.owner, f.workspaceId, async (tx) => {
    await lockSchemaShared(tx, f.workspaceId);
    await lockWhatsAppAuthorization(tx, f.workspaceId, f.userId, false);
    await tx`update workspace_members set role=${role}
      where workspace_id=${f.workspaceId} and user_id=${f.userId}`;
  });
async function activate(f: Fixture) {
  const next = await f.writeVersion();
  await f.jobs.consentVersion(f.caller, f.plan.id, next.id, jobReviewDigest(next));
  await f.jobs.approveVersion(f.caller, f.plan.id, next.id, f.version.id);
  return next;
}

it('limits first-party CLI write controls to owned Jobs and keeps browser review gated', async () => {
  const f = await fixture(4, 0, true);
  const cli = await cliLogin(f.other, 'editor');
  const input = { expectedVersionId: f.version.id, input: {} };
  const job = required((await f.jobs.start(f.other, f.plan.id, input, 'owner-start')).jobId);
  const adminJob = await f.start('admin-start');
  const reads = new JobReads(f.sql);
  expect((await reads.job(cli.read, job)).canControl).toBe(true);
  await expect(f.jobs.note(cli.write, job, 'Waiting', 'no-elevation')).resolves.toMatchObject({
    jobId: job,
    disposition: 'delivered',
  });
  await expect(f.jobs.stop(cli.read, job)).rejects.toMatchObject({ status: 403 });
  await expect(f.jobs.stop(cli.write, adminJob)).rejects.toMatchObject({ status: 404 });
  await f.jobs.pause(cli.write, f.plan.id, f.version.id, true);
  await f.jobs.pause(cli.write, f.plan.id, f.version.id, false);
  await expect(f.jobs.prepareStart(cli.decision, f.plan.id, input)).rejects.toMatchObject({
    status: 403,
  });
  await expect(f.jobs.start(cli.decision, f.plan.id, input, 'cli-start')).rejects.toMatchObject({
    status: 403,
  });
  await expect(f.jobs.startReceipt(cli.decision, f.plan.id, 'owner-start')).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    f.jobs.approveVersion(cli.decision, f.plan.id, f.version.id, f.version.id),
  ).rejects.toMatchObject({ status: 403 });
  const external: Caller = {
    ...f.other,
    person: {
      id: required(f.other.userId),
      name: 'OAuth',
      check: {
        kind: 'oauth',
        subject: required(f.other.userId),
        workspace: f.workspaceId,
        client: 'external',
      },
    },
  };
  await expect(f.jobs.stop(external, job)).rejects.toMatchObject({ status: 403 });
  await expect(
    f.jobs.stop(
      {
        ...external,
        apiKey: { hash: 'fixture' },
        person: {
          id: required(f.other.userId),
          name: 'Key',
          check: { kind: 'key', hash: 'fixture' },
        },
      },
      job,
    ),
  ).rejects.toMatchObject({ status: 403 });

  const preview = await f.jobs.preview(cli.write, f.plan.id, f.version.id, { input: {} });
  expect(await f.jobs.getPreview(cli.read, f.plan.id, f.version.id, preview.id)).toMatchObject({
    id: preview.id,
    status: 'queued',
  });
  const draft = await f.writeVersion(required(f.other.userId));
  await expect(f.jobs.preview(cli.write, f.plan.id, draft.id, { input: {} })).rejects.toMatchObject(
    { status: 404 },
  );
  const browserPreview = await f.jobs.preview(f.other, f.plan.id, draft.id, { input: {} });
  await expect(
    f.jobs.getPreview(cli.read, f.plan.id, draft.id, browserPreview.id),
  ).rejects.toMatchObject({ status: 404 });
  await expect(f.jobs.note(cli.write, job, 'Waiting', 'allowed')).resolves.toMatchObject({
    jobId: job,
    disposition: 'delivered',
  });
  await f.owner`update jobs set state='waiting',state_reason='run_failed',failing_since=now() where id=${job}`;
  await expect(f.jobs.retry(cli.write, job)).resolves.toMatchObject({ state: 'waiting' });

  const held = await holdLock(db, (tx) => tx`select id from jobs where id=${job} for update`);
  const rejected = expect(f.jobs.stop(cli.write, job)).rejects.toMatchObject({
    code: 'forbidden',
  });
  try {
    await lockWaiters(db, 1);
    await f.owner`update cli_logins set revoked_at=clock_timestamp() where id=${required(cli.write.cli).loginId}`;
  } finally {
    await held.release();
  }
  await rejected;
  expect(await reads.job(cli.read, job)).toMatchObject({ canControl: false, state: 'waiting' });
});

it('requires elevated live CLI admin access for consequential shared plan controls', async () => {
  const f = await fixture(4, 0, true, {
    ...validInput,
    properties: { description: { type: 'string' } },
  });
  const cli = await cliLogin(f.caller, 'admin');
  const input = { expectedVersionId: f.version.id, input: {} };
  await f.jobs.createTrigger(f.caller, f.plan.id, {
    expectedVersionId: f.version.id,
    mode: 'start',
    source: { kind: 'schedule', cron: '0 9 * * *' },
  });
  await expect(f.jobs.runNow(cli.decision, f.plan.id, input, 'not-elevated')).rejects.toMatchObject(
    { code: 'elevation_required' },
  );
  await cli.elevate();
  await f.jobs.pause(cli.write, f.plan.id, f.version.id, true);
  await expect(
    f.jobs.held(cli.decision, f.plan.id, { ...input, action: 'run' }),
  ).resolves.toMatchObject({ status: 'active' });
  const otherUser = required(f.other.userId);
  await f.owner`update workspace_members set role='admin' where workspace_id=${f.workspaceId}
    and user_id=${otherUser}`;
  const otherAdmin = await cliLogin(f.other, 'admin');
  await otherAdmin.elevate();
  const changed = { ...input, input: { description: 'Use the reviewed input' } };
  await expect(
    f.jobs.runNow(otherAdmin.decision, f.plan.id, changed, 'admin-changed-input'),
  ).rejects.toMatchObject({ status: 403 });
  const tick = await f.jobs.runNow(otherAdmin.decision, f.plan.id, input, 'admin-tick');
  expect(await f.jobs.get(f.caller, required(tick.jobId))).toMatchObject({
    started_by: otherAdmin.decision.actor,
    authority: { principalUserId: f.userId },
    input: {},
  });
  const delivery = await f.jobs.runNow(cli.decision, f.plan.id, changed, 'member-run');
  expect((await f.jobs.get(f.caller, required(delivery.jobId))).started_by).toEqual(
    cli.decision.actor,
  );
  expect(await f.jobs.get(f.caller, required(delivery.jobId))).toMatchObject({
    authority: { principalUserId: f.userId },
    input: changed.input,
  });
  await f.owner`update workspace_members set role='editor' where workspace_id=${f.workspaceId}
    and user_id=${f.userId}`;
  await f.jobs.pause(cli.write, f.plan.id, f.version.id, true);
  await expect(
    f.jobs.runNow(cli.decision, f.plan.id, input, 'after-downgrade'),
  ).rejects.toMatchObject({
    status: 403,
  });
});

it('discovers approved record actions and admits concurrent bulk Starts exactly once', async () => {
  const { caller, other, jobs, plan, version, workspaceId, owner, ...f } = await fixture(
    4,
    2,
    true,
  );
  const { type, record } = await f.recordFixture();
  const records = await Promise.all([record(), record(), record()]);
  const [first, second, third] = records as [string, string, string];
  const actionVersion = await jobs.createVersion(caller, plan.id, {
    name: 'Run on selected tasks',
    goal: 'Run on selected tasks',
    completionCriteria: 'Done',
    source: version.source,
    inputSchema: validInput,
    grantCeiling: emptyGrant,
    limits: { maxRuns: 4, maxDays: 1, maxSends: 0 },
    intentSteps: {},
    recordAction: { objectTypeId: type, label: 'Run on tasks' },
  });
  expect(version.validation.status).toBe('valid');
  if (version.validation.status !== 'valid') throw new Error('fixture has no artifact');
  await jobs.recordValidation(workspaceId, plan.id, actionVersion.id, version.validation);
  const reads = new JobReads(db.connect({ role: RUNTIME_ROLE }));
  expect(await reads.recordActions(other, type)).toEqual({ items: [] });
  await jobs.approveVersion(caller, plan.id, actionVersion.id, version.id);
  expect(await reads.recordActions(other, type)).toEqual({
    items: [
      {
        planId: plan.id,
        versionId: actionVersion.id,
        objectTypeId: type,
        label: 'Run on tasks',
      },
    ],
  });
  const selection = { expectedVersionId: actionVersion.id, recordIds: [second, first], input: {} };
  const prepared = await jobs.prepareBulkStart(other, plan.id, selection);
  expect(prepared.records.map(({ id }) => id)).toEqual([first, second].sort());
  expect(await owner`select id from jobs where workspace_id=${workspaceId}`).toHaveLength(0);
  const input = { ...selection, approvalProof: prepared.approvalProof };
  await expect(jobs.startBulk(caller, plan.id, input, 'foreign-proof')).rejects.toMatchObject({
    code: 'job_approval_changed',
  });
  await expect(
    jobs.startBulk(other, plan.id, { ...input, recordIds: [third] }, 'changed'),
  ).rejects.toMatchObject({
    code: 'job_approval_changed',
  });
  const [a, b] = await Promise.all([
    jobs.startBulk(other, plan.id, input, 'same-batch'),
    jobs.startBulk(other, plan.id, { ...input, recordIds: [first, second] }, 'same-batch'),
  ]);
  expect(a).toEqual(b);
  expect(a.items.map(({ recordId }) => recordId)).toEqual([first, second].sort());
  expect(await owner`select id from jobs where workspace_id=${workspaceId}`).toHaveLength(2);
  expect(await owner`select seq from job_inbox where workspace_id=${workspaceId}`).toHaveLength(2);
  const overlap = { ...selection, recordIds: [first, third] };
  const overlapPrep = await jobs.prepareBulkStart(other, plan.id, overlap);
  await expect(
    jobs.startBulk(
      other,
      plan.id,
      {
        ...overlap,
        approvalProof: overlapPrep.approvalProof,
      },
      'overlap',
    ),
  ).rejects.toMatchObject({ code: 'job_already_live' });
  expect(await owner`select id from jobs where focus_record_id=${third}`).toHaveLength(0);
  await expect(
    jobs.startBulk(other, plan.id, { ...input, recordIds: [third] }, 'same-batch'),
  ).rejects.toMatchObject({ code: 'idempotency_conflict' });

  const reviewInput = { ...selection, recordIds: [third] };
  const staged = await jobs.stageBulkStartReview(other, 'rest', plan.id, reviewInput);
  expect(staged.path).toBe(
    `/app/w/${workspaceId}/jobs/plans/${plan.id}?bulkReview=${staged.reviewId}`,
  );
  await expect(jobs.getBulkStartReview(caller, plan.id, staged.reviewId)).rejects.toMatchObject({
    status: 404,
  });
  const review = await jobs.getBulkStartReview(other, plan.id, staged.reviewId);
  expect(review).toMatchObject({ status: 'pending', input: reviewInput, receipt: null });
  await expect(
    jobs.confirmBulkStartReview(other, plan.id, review.reviewId, prepared.approvalProof),
  ).rejects.toMatchObject({ code: 'job_approval_changed' });
  const reviewed = await jobs.prepareBulkStart(other, plan.id, review.input);
  const confirm = () =>
    jobs.confirmBulkStartReview(other, plan.id, review.reviewId, reviewed.approvalProof);
  const [confirmed, replay] = await Promise.all([confirm(), confirm()]);
  expect(confirmed).toEqual(replay);
  expect(await jobs.getBulkStartReview(other, plan.id, staged.reviewId)).toMatchObject({
    status: 'confirmed',
    receipt: confirmed,
  });
  expect(await owner`select id from jobs where focus_record_id=${third}`).toHaveLength(1);
});
const emptyGrant = { records: [], model: true, tools: [] };

it('fences paused plan runs and preserves approved occurrences for resume', async () => {
  const f = await fixture(4, 0, true);
  const { type, stage, record } = await f.recordFixture();
  const focus = await record();
  await f.jobs.createTrigger(f.caller, f.plan.id, {
    expectedVersionId: f.version.id,
    mode: 'start',
    keyMode: 'occurrence',
    source: {
      kind: 'record_change',
      objectTypeId: type,
      operation: 'update',
      fieldKey: stage,
      enteredValue: 'done',
    },
  });
  const running = await f.start('running');
  let claimed = required(await f.engine.claim(f.workspaceId, running));
  for (let attempt = 1; attempt < 3; attempt++) {
    await f.engine.fail(claimed.lease, 'interrupted');
    claimed = required(await f.engine.claim(f.workspaceId, running));
  }
  const { lease } = claimed;
  expect(claimed.run.attempt).toBe(3);
  await Promise.all([
    f.jobs.pause(f.other, f.plan.id, f.version.id, true),
    f.jobs.pause(f.caller, f.plan.id, f.version.id, true),
  ]);
  expect(await f.owner`select fence::text as fence from job_runs where id=${lease.runId}`).toEqual([
    { fence: String(BigInt(lease.fence) + 1n) },
  ]);
  await expect(f.engine.context(lease)).rejects.toMatchObject({ code: 'stale_lease' });
  expect(await f.engine.claim(f.workspaceId, running)).toBeNull();
  await expect(f.start('paused')).rejects.toMatchObject({ code: 'stale_version' });
  await inWorkspace(f.sql, f.workspaceId, async (tx) => {
    await lockSchemaShared(tx, f.workspaceId);
    await lockJobConfiguration(tx, f.workspaceId);
    await captureJobTransitions(tx, f.workspaceId, [
      {
        recordId: focus,
        objectTypeId: type,
        operation: 'update',
        before: { [stage]: 'todo' },
        after: { [stage]: 'done' },
        cause: [],
        causeDepth: 0,
      },
    ]);
  });
  expect(await f.jobs.sources.process(f.workspaceId)).toBe(0);
  expect(
    await f.owner`select version_id,routed_at from job_trigger_occurrences where plan_id=${f.plan.id}`,
  ).toEqual([{ version_id: f.version.id, routed_at: null }]);

  const held = await f.jobs.held(f.caller, f.plan.id, {
    expectedVersionId: f.version.id,
    action: 'run',
  });
  expect(held).toMatchObject({ status: 'active', affectedJobs: 1 });
  const resumed = required(await f.engine.claim(f.workspaceId, running));
  expect(resumed.lease.runId).toBe(lease.runId);
  expect(resumed.lease.fence).not.toBe(lease.fence);
  expect(resumed.run.attempt).toBe(3);
  await Promise.all([f.jobs.sources.process(f.workspaceId), f.jobs.sources.process(f.workspaceId)]);
  expect(await f.owner`select version_id from jobs where focus_record_id=${focus}`).toEqual([
    { version_id: f.version.id },
  ]);
  await f.jobs.pause(f.caller, f.plan.id, f.version.id, true);
  expect(
    await f.jobs.held(f.caller, f.plan.id, { expectedVersionId: f.version.id, action: 'discard' }),
  ).toMatchObject({ status: 'paused', affectedJobs: 2 });
  expect((await f.jobs.get(f.caller, running)).state).toBe('stopped');
});

it('discards captured starts and overdue timers before a paused plan resumes', async () => {
  const f = await fixture(4, 0, true);
  const { type, stage, record } = await f.recordFixture();
  const focus = await record();
  await f.jobs.createTrigger(f.caller, f.plan.id, {
    expectedVersionId: f.version.id,
    mode: 'start',
    keyMode: 'occurrence',
    source: {
      kind: 'record_change',
      objectTypeId: type,
      operation: 'update',
      fieldKey: stage,
      enteredValue: 'done',
    },
  });
  const job = await f.start('held-timer');
  const { lease } = required(await f.engine.claim(f.workspaceId, job));
  await f.engine.settle(lease, {
    ...report,
    ending: { kind: 'wait', next: { delayMs: 60_000, reason: 'Check again' } },
  });
  await f.jobs.pause(f.caller, f.plan.id, f.version.id, true);
  await f.owner`update jobs set timer_at=clock_timestamp() where id=${job}`;
  await inWorkspace(f.sql, f.workspaceId, async (tx) => {
    await lockSchemaShared(tx, f.workspaceId);
    await lockJobConfiguration(tx, f.workspaceId);
    await captureJobTransitions(tx, f.workspaceId, [
      {
        recordId: focus,
        objectTypeId: type,
        operation: 'update',
        before: { [stage]: 'todo' },
        after: { [stage]: 'done' },
        cause: [],
        causeDepth: 0,
      },
    ]);
  });
  const discard = { expectedVersionId: f.version.id, action: 'discard' } as const;
  expect(
    (
      await Promise.all([
        f.jobs.held(f.caller, f.plan.id, discard),
        f.jobs.held(f.caller, f.plan.id, discard),
      ])
    )
      .map(({ affectedJobs }) => affectedJobs)
      .sort(),
  ).toEqual([0, 1]);
  await f.jobs.pause(f.caller, f.plan.id, f.version.id, false);
  expect(await f.jobs.sources.process(f.workspaceId)).toBe(0);
  expect(await f.engine.claim(f.workspaceId)).toBeNull();
  expect(await f.jobs.get(f.caller, job)).toMatchObject({ state: 'stopped' });
  expect(
    await f.owner`select disposition from job_delivery_receipts
    where plan_id=${f.plan.id} and source_kind='record_change'`,
  ).toEqual([{ disposition: 'ignored' }]);
});

it.each(['archive', 'withdraw'] as const)(
  'keeps paused work stopped when an admin chooses %s',
  async (action) => {
    const f = await fixture(4, 0, true);
    const job = await f.start('held-on-close');
    const { lease } = required(await f.engine.claim(f.workspaceId, job));
    const reserved = await inWorkspace(f.sql, f.workspaceId, (tx) =>
      reserveJobAction(tx, lease, modelAction),
    );
    await f.jobs.pause(f.caller, f.plan.id, f.version.id, true);
    if (action === 'archive') {
      await f.jobs.archive(f.caller, f.plan.id);
    } else {
      const next = await activate(f);
      await f.jobs.withdrawVersion(f.caller, f.plan.id, next.id);
    }
    expect(await f.engine.claim(f.workspaceId, job)).toBeNull();
    await expect(f.engine.context(lease)).rejects.toMatchObject({ code: 'stale_lease' });
    expect(await f.jobs.get(f.caller, job)).toMatchObject({ state: 'stopped' });
    expect(await f.owner`select state,failure_code from job_runs where id=${lease.runId}`).toEqual([
      { state: 'fenced', failure_code: 'paused_plan_closed' },
    ]);
    expect(
      await f.owner`select status,error_code from job_actions where id=${reserved.id}`,
    ).toEqual([{ status: 'failed', error_code: 'job_closed_before_dispatch' }]);
  },
);

it('lists the jobs whose plan a member can no longer see, such as an archived plan’s', async () => {
  const f = await fixture(4, 0, true);
  const job = await f.start('outlives-its-plan');
  const reads = new JobReads(f.sql);
  const editor: Caller = {
    ...f.caller,
    scopes: f.caller.scopes.filter((scope) => scope !== 'admin'),
  };
  // A shared plan stays visible to its trigger member; for anyone else, only while it is active.
  await f.owner`update job_plan_versions set grant_ceiling=jsonb_set(grant_ceiling,'{triggerMember,userId}',
    to_jsonb(${required(f.other.userId)}::text)) where plan_id=${f.plan.id}`;
  expect((await reads.listJobs(editor, { limit: 10, planHidden: true })).items).toEqual([]);
  await f.jobs.archive(f.caller, f.plan.id);
  expect((await reads.listPlans(editor, { limit: 10 })).items).toEqual([]);
  expect(
    (await reads.listJobs(editor, { limit: 10, planHidden: true, ended: false })).items,
  ).toEqual([expect.objectContaining({ id: job })]);
  expect((await reads.listJobs(f.caller, { limit: 10, planHidden: true })).items).toEqual([]);
});

it('runs an approved schedule now exactly once without moving the automatic tick', async () => {
  const f = await fixture(4, 0, true, {
    ...validInput,
    properties: { optional: { type: 'string' } },
  });
  const trigger = required(
    await f.jobs.createTrigger(f.caller, f.plan.id, {
      expectedVersionId: f.version.id,
      mode: 'start',
      source: { kind: 'schedule', cron: '0 9 * * *' },
    }),
  );
  const timing = () => f.owner`select next_tick_at,due_at from job_triggers where id=${trigger.id}`;
  const before = await timing();
  const input = { expectedVersionId: f.version.id, input: {} };
  const [one, two] = await Promise.all([
    f.jobs.runNow(f.caller, f.plan.id, input, 'schedule-key'),
    f.jobs.runNow(f.caller, f.plan.id, input, 'schedule-key'),
  ]);
  expect(one).toEqual(two);
  expect(await timing()).toEqual(before);
  const job = await f.jobs.get(f.caller, required(one.jobId));
  expect(job.authority).toMatchObject({ trigger: true, principalUserId: f.userId });
  expect(job.started_by).toMatchObject({ type: 'user', id: f.userId });
  await f.owner`update workspace_members set role='admin'
    where workspace_id=${f.workspaceId} and user_id=${f.other.userId}`;
  const changed = { ...input, input: { optional: 'Different input' } };
  await expect(f.jobs.runNow(f.other, f.plan.id, changed, 'other-input')).rejects.toMatchObject({
    status: 403,
  });
  await expect(f.jobs.runNow(f.other, f.plan.id, input, 'other-tick')).resolves.toMatchObject({
    disposition: 'started',
  });
  await expect(f.jobs.runNow(f.caller, f.plan.id, changed, 'own-input')).resolves.toMatchObject({
    disposition: 'started',
  });
  await f.jobs.pause(f.caller, f.plan.id, f.version.id, true);
  await expect(f.jobs.runNow(f.caller, f.plan.id, input, 'new-key')).rejects.toMatchObject({
    code: 'stale_version',
  });
  expect(await f.jobs.runNow(f.caller, f.plan.id, input, 'schedule-key')).toEqual(one);
});

it('previews an unapproved version in the sandbox and reports where live results are needed', async () => {
  const { jobs, plan, caller, other, owner, workspaceId } = await fixture(4, 2, true);
  const source = `export async function main({ retainer, deliveries }: JobContext): Promise<JobReport> {
    await retainer.model({scope: 'batch', step: 'draft', item: deliveries[0].id}, {
      instructions: 'Prepare a draft',
      output: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] }
    });
    return { ending: {kind: 'finish', outcome: 'unreachable'}, notes: {}, log: '', changed: true };
  }`;
  const version = await jobs.createVersion(caller, plan.id, {
    name: 'Show the first effect',
    goal: 'Show the first effect',
    completionCriteria: 'Has a draft',
    source,
    inputSchema: validInput,
    grantCeiling: emptyGrant,
    limits: { maxRuns: 1, maxDays: 1, maxSends: 0 },
    intentSteps: { draft: { scope: 'batch', operation: 'model.generate' } },
  });
  await expect(jobs.preview(other, plan.id, version.id, { input: {} })).rejects.toMatchObject({
    status: 404,
  });
  const queued = await jobs.preview(caller, plan.id, version.id, { input: {} });
  expect(queued).toMatchObject({
    status: 'queued',
    versionId: version.id,
    permissions: ['Use a model'],
  });
  await expect(jobs.getPreview(other, plan.id, version.id, queued.id)).rejects.toMatchObject({
    status: 404,
  });
  const sql = db.connect({ role: RUNTIME_ROLE });
  let invocations = 0;
  const process = () =>
    processJobPreview(sql, workspaceId, async (claim) => {
      invocations++;
      const deadline = AbortSignal.timeout(20_000);
      const checked = await checkJobPlan(
        claim.version.source,
        {
          input: validInput,
          model: true,
          tools: [],
          objects: [],
        },
        deadline,
      );
      expect(checked.problems).toEqual([]);
      return {
        evidence: await previewJobPlan(required(checked.artifact), claim.preview, deadline),
      };
    });
  await Promise.all([process(), process()]);
  expect(invocations).toBe(1);
  expect(await jobs.getPreview(caller, plan.id, version.id, queued.id)).toMatchObject({
    status: 'incomplete',
    evidence: {
      code: 'requires_live_result',
      operations: [{ operation: 'model.generate', disposition: 'requires_live_result' }],
    },
  });
  expect(await owner`select input,attempt_id from job_previews where id=${queued.id}`).toEqual([
    { input: null, attempt_id: null },
  ]);
  expect(
    await owner`select id from job_plan_versions where id=${version.id} and approved_at is not null`,
  ).toEqual([]);
  expect(await owner`select id from jobs where workspace_id=${workspaceId}`).toEqual([]);
  expect(await owner`select id from job_actions where workspace_id=${workspaceId}`).toEqual([]);
});
const modelAction: JobActionRequest = {
  intent: { scope: 'batch', step: 'summary', item: 'first' },
  operation: { kind: 'model', operation: 'model.generate' },
  input: { text: 'draft' },
};

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('expected a persisted row');
  return value;
}

async function fixture(maxRuns = 4, maxSends = 2, shared = false, inputSchema = validInput) {
  const workspaceId = randomUUID(),
    org = randomUUID(),
    userId = randomUUID(),
    otherUser = randomUUID();
  const owner = db.owner;
  await owner`insert into organizations(id,name) values(${org},'Jobs tests')`;
  await owner`insert into workspaces(id,organization_id,slug,name) values(${workspaceId},${org},${workspaceId},'Jobs tests')`;
  async function person(id: string, role: 'admin' | 'editor') {
    const token = randomUUID();
    await owner`insert into users(id,name,email) values(${id},${role},${`${id}@example.test`})`;
    await owner`insert into organization_members(organization_id,user_id,role) values(${org},${id},'member')`;
    await owner`insert into workspace_members(organization_id,workspace_id,user_id,role) values(${org},${workspaceId},${id},${role})`;
    await owner`insert into sessions(token,user_id,expires_at) values(${token},${id},now()+interval '1 hour')`;
    return {
      workspaceId,
      userId: id,
      actor: { type: 'user', id, name: role },
      scopes: role === 'admin' ? ['admin', 'read', 'write', 'schema:write'] : ['write', 'read'],
      person: { id, name: role, check: { kind: 'session', token } },
    } satisfies Caller;
  }
  const caller = await person(userId, 'admin'),
    other = await person(otherUser, 'editor');
  const sql = db.connect({ role: RUNTIME_ROLE });
  const jobs = new Jobs(sql, { approvalSecret: 'jobs-test-secret' });
  const engine = new JobEngine(sql, 'jobs-test-ending-secret');
  const plan = required(await jobs.createPlan(caller, shared ? 'shared' : 'one_off'));
  const writeVersion = async (triggerUserId: string = userId) => {
    const version = required(
      await jobs.createVersion(caller, plan.id, {
        name: 'Proceed',
        goal: 'Proceed',
        completionCriteria: 'Done',
        source: 'export function main() {}',
        inputSchema,
        grantCeiling: shared
          ? { ...emptyGrant, triggerMember: { userId: triggerUserId, accounts: [] } }
          : emptyGrant,
        limits: { maxRuns, maxDays: 5, maxSends },
        intentSteps: { summary: { operation: 'model.generate', scope: 'batch' } },
      }),
    );
    return jobs.recordValidation(workspaceId, plan.id, version.id, {
      status: 'valid',
      sourceDigest: version.source_digest,
      sdkVersion: version.sdk_version,
      artifact: {
        sdkVersion: 2,
        sourceDigest: version.source_digest,
        sdkDigest: 'a'.repeat(64),
        compiledDigest: createHash('sha256').update(version.source).digest('hex'),
        javascript: version.source,
      },
    });
  };
  const version = await writeVersion();
  if (shared) {
    await jobs.consentVersion(caller, plan.id, version.id, jobReviewDigest(version));
    await jobs.approveVersion(caller, plan.id, version.id, null);
  }
  async function start(key = 'start', focusRecordId?: string) {
    const input = {
      expectedVersionId: version.id,
      input: {},
      ...(focusRecordId ? { focusRecordId } : {}),
    };
    const prepared = await jobs.prepareStart(caller, plan.id, input);
    const accepted = await jobs.start(
      caller,
      plan.id,
      { ...input, approvalProof: prepared.approvalProof },
      key,
    );
    return required(accepted.jobId);
  }
  async function recordFixture() {
    expect(
      (
        await inWorkspace(sql, workspaceId, (tx) =>
          applyTemplate(tx, {
            workspaceId,
            actor: caller.actor,
            scopes: caller.scopes,
            name: 'starter',
            trusted: true,
          }),
        )
      ).status,
    ).toBe('applied');
    const schema = await inWorkspace(sql, workspaceId, async (tx) => {
      await lockSchemaShared(tx, workspaceId);
      return getSchema(tx, workspaceId);
    });
    const object = required(schema.objectsByName.get('task'));
    const stage = required(object.fieldsByName.get('status')).key;
    const record = async () =>
      (await createRecord(sql, caller, 'task', { title: 'task' })).record.id;
    return { type: object.id, stage, record };
  }
  return {
    workspaceId,
    org,
    userId,
    owner,
    caller,
    other,
    jobs,
    engine,
    plan,
    version,
    writeVersion,
    sql,
    start,
    recordFixture,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

it('reports whether a signed-in member can edit the plan', async () => {
  const f = await fixture(4, 0, true);
  const reads = new JobReads(f.sql);
  const personal = required(await f.jobs.createPlan(f.other, 'one_off'));
  expect(await reads.plan(f.caller, f.plan.id)).toMatchObject({ canEdit: true });
  expect(await reads.plan(f.other, f.plan.id)).toMatchObject({ canEdit: true });
  expect(await reads.plan(f.caller, personal.id)).toMatchObject({ canEdit: false });
  expect(await reads.plan(f.other, personal.id)).toMatchObject({ canEdit: true });
});

it('names who approved each version of a plan', async () => {
  const f = await fixture(4, 0, true);
  const reads = new JobReads(f.sql);
  const [version] = (await reads.plan(f.caller, f.plan.id)).versions;
  expect(version?.approvedAt).toEqual(expect.any(String));
  expect(version?.approvedBy).toBe(f.caller.actor.name);
  await f.owner`update job_plan_versions set approved_by=null where id=${f.version.id}`;
  const [unnamed] = (await reads.plan(f.caller, f.plan.id)).versions;
  expect(unnamed?.approvedBy).toBeNull();
});

it('applies the legacy dispatch limit after excluding older Jobs tasks', async () => {
  const f = await fixture();
  const jobId = await f.start();
  const run = required(await f.engine.claim(f.workspaceId, jobId));
  const action = await inWorkspace(f.sql, f.workspaceId, (tx) =>
    reserveJobAction(tx, run.lease, modelAction),
  );
  const jobsTask = randomUUID();
  const extensionTask = randomUUID();
  await f.owner`insert into agent_sessions(id,workspace_id,kind,owner,tools,system_blocks,limits)
    select id,${f.workspaceId},'task',${`user:${f.userId}`},'[]','[]','{}'
    from unnest(${[jobsTask, extensionTask]}::uuid[]) as id`;
  await f.owner`insert into agent_tasks(
    session_id,workspace_id,task_key,caller_kind,mode,state,tool_groups,output_schema,
    available_at,expires_at,job_run_id,job_action_id,job_fence,job_dispatch_nonce,
    extension_job_id,installation_id)
    values
      (${jobsTask},${f.workspaceId},'job','job','run','queued','[]','{}',now()-interval '3 seconds',
        now()+interval '1 minute',${run.run.id},${action.id},1,${randomUUID()},null,null),
      (${extensionTask},${f.workspaceId},'extension','extension','run','queued','[]','{}',
        now()-interval '2 seconds',now()+interval '1 minute',null,null,null,null,
        ${randomUUID()},${randomUUID()})`;
  const executor = db.connect({ role: 'retainer_executor' });
  const due = (limit: number) =>
    executor<{ session_id: string }[]>`select session_id from retainer_agent_tasks_due(${limit})`;
  expect(await due(1)).toEqual([{ session_id: extensionTask }]);
  expect(await due(2)).toEqual([{ session_id: extensionTask }]);
});

it('discloses shared plan code only to its authorized reviewers', async () => {
  const f = await fixture(4, 2, true);
  const reads = new JobReads(f.sql);
  const ordinary = await reads.plan(f.other, f.plan.id);
  expect(ordinary.versions[0]).not.toHaveProperty('source');
  expect((await reads.plan(f.caller, f.plan.id)).versions[0]?.source).toBe(f.version.source);
  const proposed = await f.jobs.createVersion(f.caller, f.plan.id, {
    name: 'Proceed',
    goal: 'Proceed',
    completionCriteria: 'Done',
    source: 'export function main() {}',
    inputSchema: validInput,
    grantCeiling: { ...emptyGrant, triggerMember: { userId: f.other.userId, accounts: [] } },
    limits: { maxRuns: 1, maxDays: 1, maxSends: 0 },
    intentSteps: {},
  });
  const named = await reads.plan(f.other, f.plan.id);
  expect(named.versions.find(({ id }) => id === proposed.id)?.source).toBe(proposed.source);
});

it('claims each pending plan check once and rejects its stale result after recovery', async () => {
  const { jobs, owner, caller, plan, workspaceId } = await fixture();
  const draft = async () =>
    jobs.createVersion(caller, plan.id, {
      name: 'Proceed',
      goal: 'Proceed',
      completionCriteria: 'Done',
      source: 'export function main() {}',
      inputSchema: validInput,
      grantCeiling: emptyGrant,
      limits: { maxRuns: 1, maxDays: 1, maxSends: 0 },
      intentSteps: {},
    });
  const first = await draft();
  const second = await draft();
  const taken = await Promise.all([
    jobs.claimValidation(workspaceId),
    jobs.claimValidation(workspaceId),
  ]);
  expect(taken.map((version) => version?.id).sort()).toEqual([first.id, second.id].sort());
  expect(await jobs.claimValidation(workspaceId)).toBeUndefined();

  await owner`update job_plan_versions set validation=validation||'{"nextCheckAt":"2000-01-01"}' where id=${first.id}`;
  const recovered = await jobs.claimValidation(workspaceId);
  expect(recovered).toMatchObject({ id: first.id, validation: { attempt: 2 } });
  const rejected = {
    status: 'invalid',
    sourceDigest: first.source_digest,
    sdkVersion: first.sdk_version,
  } as const;
  await expect(
    jobs.recordValidation(workspaceId, plan.id, first.id, rejected, 1),
  ).rejects.toMatchObject({ code: 'stale_version' });
  expect(await jobs.recordValidation(workspaceId, plan.id, first.id, rejected, 2)).toMatchObject({
    validation: rejected,
  });
});

async function sandboxTool(f: Fixture, jobId: string) {
  const binding: JobAccountBinding = {
    provider: 'gmail',
    installationId: randomUUID(),
    registrationId: randomUUID(),
    connectionId: randomUUID(),
    ownerId: f.userId,
    generation: 1,
  };
  const { owner, workspaceId, caller, version } = f;
  await owner`insert into extension_installations(id,workspace_id,registration_id,version,release_digest,state,connection_health,
    granted_actor,granted_scopes,created_by) values(${binding.installationId},${workspaceId},${binding.registrationId},'1.0.0','test-release','active','ok',
    'agent','["read","write"]',${owner.json(caller.actor)})`;
  await owner`insert into extension_connections(id,workspace_id,installation_id,owner,owner_id,state,settings)
    values(${binding.connectionId},${workspaceId},${binding.installationId},${owner.json(caller.actor)},${f.userId},'active','{"gmailCompose":true}')`;
  const tool = {
    operation: 'gmail_send_email',
    registrationId: binding.registrationId,
    functionId: randomUUID(),
    effectClass: 'send',
    connection: 'member',
    inputDigest: 'test',
    outputDigest: 'test',
  };
  await owner`update job_plan_versions set intent_steps=intent_steps||'{"send":{"scope":"job","operation":"gmail_send_email"}}' where id=${version.id}`;
  await owner`update jobs set authority=authority||${owner.json({ tools: [tool], accounts: [binding] })}::jsonb where id=${jobId}`;
  return {
    binding,
    request: {
      intent: { scope: 'job', step: 'send', item: 'delivery' },
      operation: { kind: 'tool', operation: 'gmail_send_email' },
      input: { body: 'hello' },
    } satisfies JobActionRequest,
  };
}

async function dispatch(f: Fixture, run: ClaimedJobRun, actionId: string, connectionId: string) {
  return inWorkspace(f.sql, f.workspaceId, async (tx) => {
    await claimJobThread(tx, run.lease, actionId, {
      provider: 'gmail',
      accountId: connectionId,
      providerThreadId: 'thread',
    });
    return submitJobAction(tx, run.lease, actionId, { providerDraftId: 'draft' });
  });
}

describe('Jobs transaction engine', () => {
  it('deduplicates simultaneous one-off Start and retries the original receipt after completion', async () => {
    const f = await fixture();
    const input = { expectedVersionId: f.version.id, input: {} };
    const prepared = await f.jobs.prepareStart(f.caller, f.plan.id, input);
    const start = () =>
      f.jobs.start(
        f.caller,
        f.plan.id,
        { ...input, approvalProof: prepared.approvalProof },
        'same',
      );
    const both = await Promise.all([start(), start()]);
    expect(both[0]).toEqual(both[1]);
    const jobId = required(both[0].jobId);
    await f.engine.settle(required(await f.engine.claim(f.workspaceId, jobId)).lease, report);
    expect(await start()).toEqual(both[0]);
    await expect(
      f.jobs.start(f.other, f.plan.id, { ...input, approvalProof: prepared.approvalProof }, 'same'),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('claims once, keeps the claimed batch after lease loss and handles a late delivery on a new run', async () => {
    const f = await fixture();
    const jobId = await f.start();
    const claims = await Promise.all([
      f.engine.claim(f.workspaceId, jobId),
      f.engine.claim(f.workspaceId, jobId),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const first = required(claims.find(Boolean));
    await f.jobs.note(f.caller, jobId, 'late', 'late');
    await f.owner`update job_runs set lease_until=clock_timestamp()-interval '1 second',effects_until=clock_timestamp()-interval '2 seconds' where id=${first.run.id}`;
    const recovered = required(await f.engine.claim(f.workspaceId, jobId));
    expect(recovered.run.id).toBe(first.run.id);
    expect(recovered.lease.fence).not.toBe(first.lease.fence);
    expect(recovered.deliveries.map((delivery) => delivery.id)).toEqual(
      first.deliveries.map((delivery) => delivery.id),
    );
    await expect(f.engine.settle(first.lease, report)).rejects.toMatchObject({
      code: 'stale_lease',
    });
    expect((await f.engine.settle(recovered.lease, report)).state).toBe('running');
    const second = required(await f.engine.claim(f.workspaceId, jobId));
    expect(second.deliveries.map(({ kind }) => kind)).toEqual(['note']);
    expect((await f.engine.settle(second.lease, report)).state).toBe('done');
  });

  it('serializes finish with delivery and keeps late rows on the final run', async () => {
    const f = await fixture(1);
    const id = await f.start();
    const run = required(await f.engine.claim(f.workspaceId, id));
    const [delivery, settlement] = await Promise.allSettled([
      f.jobs.note(f.caller, id, 'late', 'last'),
      f.engine.settle(run.lease, report),
    ]);
    expect(settlement.status).toBe('fulfilled');
    const result = await f.jobs.get(f.caller, id);
    expect(result.state).toBe(delivery.status === 'fulfilled' ? 'expired' : 'done');
    const rows = await f.owner<
      { kind: string; handled_at: Date | null }[]
    >`select kind,handled_at from job_inbox where job_id=${id} order by seq`;
    expect(rows[0]?.handled_at).toBeInstanceOf(Date);
    if (delivery.status === 'fulfilled')
      expect(rows[1]).toEqual({ kind: 'note', handled_at: null });
  });

  it('checks the timer identity and claim cutoff, and admits only one due wake', async () => {
    const f = await fixture();
    const id = await f.start();
    const run = required(await f.engine.claim(f.workspaceId, id));
    const validated = await f.engine.validateEnding(run.lease, {
      kind: 'wait',
      next: { delayMs: 60000, reason: 'check back' },
    });
    await f.engine.settle(run.lease, {
      ...report,
      ending: validated.ending,
      endingProof: validated.proof,
    });
    expect(await f.engine.claim(f.workspaceId, id)).toBeNull();
    await f.owner`update jobs set timer_at=clock_timestamp()-interval '1 second' where id=${id}`;
    expect(
      (await Promise.all([f.engine.tick(f.workspaceId), f.engine.tick(f.workspaceId)])).reduce(
        (a, b) => a + b,
      ),
    ).toBe(1);
    const wake = required(await f.engine.claim(f.workspaceId, id));
    expect(wake.deliveries.map(({ kind, payload }) => [kind, payload.reason])).toEqual([
      ['timer', 'check back'],
    ]);
  });

  it('fences before a final time-limit run and permits that attempt to settle', async () => {
    const f = await fixture();
    const id = await f.start();
    const prior = required(await f.engine.claim(f.workspaceId, id));
    await f.owner`update jobs set expires_at=clock_timestamp()-interval '1 second' where id=${id}`;
    await f.engine.tick(f.workspaceId);
    await expect(f.engine.settle(prior.lease, report)).rejects.toMatchObject({
      code: 'stale_lease',
    });
    const final = required(await f.engine.claim(f.workspaceId, id));
    expect(final.run.final_reason).toBe('time_limit');
    expect(final.deliveries.map(({ kind }) => kind)).toEqual(['start', 'expiry']);
    expect((await f.engine.settle(final.lease, report)).state).toBe('done');
  });

  it('gives a delayed final claim a full window and expires unclaimed final work', async () => {
    const f = await fixture(4, 0, true);
    const id = await f.start();
    const unclaimed = await f.start('unclaimed');
    await f.owner`update jobs set expires_at=clock_timestamp()-interval '1 second'
      where id in (${id},${unclaimed})`;
    await f.engine.tick(f.workspaceId);
    await f.owner`update jobs set final_due_at=clock_timestamp()-interval '90 seconds' where id=${id}`;
    const final = required(await f.engine.claim(f.workspaceId, id));
    expect(final.run.final_reason).toBe('time_limit');
    expect(final.run.effects_until?.getTime()).toBe(final.run.claimed_at.getTime() + 120_000);
    expect(final.run.retry_until.getTime()).toBe(final.run.claimed_at.getTime() + 135_000);

    await f.owner`update jobs set final_due_at=clock_timestamp()-interval '140 seconds'
      where id in (${id},${unclaimed})`;
    expect(await f.engine.claim(f.workspaceId, unclaimed)).toBeNull();
    expect(await f.engine.tick(f.workspaceId)).toBe(1);
    expect(await f.jobs.get(f.caller, unclaimed)).toMatchObject({ state: 'expired' });
    expect((await f.engine.settle(final.lease, report)).state).toBe('done');
  });

  it('discovers a paused final job when its claimed report window ends', async () => {
    const f = await fixture(4, 0, true);
    const id = await f.start();
    await f.owner`update jobs set expires_at=clock_timestamp()-interval '1 second' where id=${id}`;
    expect(await f.engine.tick(f.workspaceId)).toBe(1);
    const final = required(await f.engine.claim(f.workspaceId, id));
    await f.jobs.pause(f.caller, f.plan.id, f.version.id, true);
    await f.owner`update jobs set final_due_at=clock_timestamp()-interval '140 seconds' where id=${id}`;

    const executor = db.connect({ role: 'retainer_executor' });
    const due = async () =>
      (
        await executor<
          { workspace_id: string }[]
        >`select workspace_id from retainer_jobs_due(null,500)`
      ).some(({ workspace_id }) => workspace_id === f.workspaceId);
    expect(await due()).toBe(false);

    await f.owner`update job_runs set retry_until=clock_timestamp()-interval '1 second'
      where id=${final.run.id}`;
    expect(await due()).toBe(true);
    expect(await f.engine.tick(f.workspaceId)).toBe(1);
    expect(await f.jobs.get(f.caller, id)).toMatchObject({ state: 'expired' });
    expect(await due()).toBe(false);
  });

  it('binds each question to its recipient and atomically stores exactly one answer', async () => {
    const f = await fixture();
    const id = await f.start();
    const run = required(await f.engine.claim(f.workspaceId, id));
    for (const option of [' '.repeat(10), 'x'.repeat(501)]) {
      const ending = { kind: 'ask' as const, question: 'Proceed?', options: [option] };
      expect(jobEndingSchema.safeParse(ending).success).toBe(false);
      await expect(f.engine.validateEnding(run.lease, ending)).rejects.toMatchObject({
        name: 'ZodError',
      });
    }
    await f.engine.settle(run.lease, {
      ...report,
      ending: { kind: 'ask', question: 'Proceed?', options: [' yes ', 'no'] },
    });
    const question = required((await f.jobs.get(f.caller, id)).question);
    expect(question.options).toEqual(['yes', 'no']);
    const answer = jobAnswerSchema.parse({ option: ' yes ' });
    await expect(
      f.jobs.answer(f.other, String(question.id), { option: 'yes' }),
    ).rejects.toMatchObject({ status: 404 });
    const answers = await Promise.allSettled([
      f.jobs.answer(f.caller, String(question.id), { option: required(answer.option) }),
      f.jobs.answer(f.caller, String(question.id), { option: 'no' }),
    ]);
    expect(answers.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(
      required(await f.engine.claim(f.workspaceId, id)).deliveries.map(({ kind }) => kind),
    ).toEqual(['answer']);
  });

  async function asking() {
    const f = await fixture();
    const id = await f.start();
    const run = required(await f.engine.claim(f.workspaceId, id));
    await f.engine.settle(run.lease, {
      ...report,
      ending: { kind: 'ask', question: 'Proceed?', options: ['yes', 'no'] },
    });
    const question = String(required((await f.jobs.get(f.caller, id)).question).id);
    return { ...f, id, question };
  }
  const read = { status: 409, code: 'job_delivery_read' };

  it('takes an answer or a note back only while no run has read it', async () => {
    const f = await asking();
    const { id, question } = f;
    await expect(f.jobs.withdrawAnswer(f.caller, question, randomUUID())).rejects.toMatchObject(
      read,
    );

    const first = await f.jobs.answer(f.caller, question, { option: 'yes' });
    await expect(f.jobs.withdrawAnswer(f.other, question, first.id)).rejects.toMatchObject({
      status: 404,
    });
    await f.jobs.withdrawAnswer(f.caller, question, first.id);
    expect(await f.jobs.get(f.caller, id)).toMatchObject({
      state: 'needs_you',
      question: { id: question },
    });
    expect(await f.engine.claim(f.workspaceId, id)).toBeNull();

    // The same question takes a new answer, which an undo of the first leaves alone.
    const second = await f.jobs.answer(f.caller, question, { option: 'no' });
    await expect(f.jobs.withdrawAnswer(f.caller, question, first.id)).rejects.toMatchObject(read);
    const kept = await f.jobs.note(f.caller, id, 'Keep this', 'kept');
    const dropped = await f.jobs.note(f.caller, id, 'Drop this', 'dropped');
    await expect(f.jobs.withdrawNote(f.other, id, dropped.id)).rejects.toMatchObject({
      status: expect.any(Number),
    });
    await f.jobs.withdrawNote(f.caller, id, dropped.id);
    await f.jobs.withdrawAnswer(f.caller, question, second.id);
    const next = required(await f.engine.claim(f.workspaceId, id));
    expect(next.deliveries.map(({ kind }) => kind)).toEqual(['note']);
    await expect(f.jobs.withdrawNote(f.caller, id, kept.id)).rejects.toMatchObject(read);
  });

  it('keeps an answer and a note that a failed run already read', async () => {
    const f = await asking();
    const answer = await f.jobs.answer(f.caller, f.question, { option: 'yes' });
    const note = await f.jobs.note(f.caller, f.id, 'Read by the failed run', 'read');
    for (let attempt = 1; attempt <= 3; attempt++) {
      const run = required(await f.engine.claim(f.workspaceId, f.id));
      await f.engine.fail(run.lease, 'interrupted');
    }
    const scheduled = [{ state: 'waiting', next_run_at: expect.any(Date) }];
    expect(await f.owner`select state,next_run_at from jobs where id=${f.id}`).toEqual(scheduled);
    expect(
      await f.owner`select 1 from job_inbox where job_id=${f.id} and run_id is null`,
    ).toHaveLength(2);
    await expect(f.jobs.withdrawAnswer(f.caller, f.question, answer.id)).rejects.toMatchObject(
      read,
    );
    await expect(f.jobs.withdrawNote(f.caller, f.id, note.id)).rejects.toMatchObject(read);
    // What arrives after it can still be taken back, and the retry stays scheduled.
    const later = await f.jobs.note(f.caller, f.id, 'Not read yet', 'later');
    await f.jobs.withdrawNote(f.caller, f.id, later.id);
    expect(await f.owner`select state,next_run_at from jobs where id=${f.id}`).toEqual(scheduled);
  });

  it.each(['answer', 'note'] as const)(
    'lets either the undo or the run have %s, never both',
    async (kind) => {
      for (let round = 0; round < 5; round++) {
        const f = await asking();
        const sent =
          kind === 'answer'
            ? await f.jobs.answer(f.caller, f.question, { option: 'yes' })
            : await f.jobs.note(f.caller, f.id, 'Maybe', 'maybe');
        const [undone, claimed] = await Promise.allSettled([
          kind === 'answer'
            ? f.jobs.withdrawAnswer(f.caller, f.question, sent.id)
            : f.jobs.withdrawNote(f.caller, f.id, sent.id),
          f.engine.claim(f.workspaceId, f.id),
        ]);
        if (claimed.status === 'rejected') throw claimed.reason;
        if (claimed.value) {
          expect(claimed.value.deliveries.map((delivery) => delivery.kind)).toEqual([kind]);
          expect(undone).toMatchObject({ status: 'rejected', reason: read });
        } else expect(undone.status).toBe('fulfilled');
        const [row] = await f.owner<
          { open: boolean }[]
        >`select closed_at is null as open from job_questions where id=${f.question}`;
        expect(row?.open).toBe(kind === 'note' || !claimed.value);
      }
    },
  );

  it('fences an ask report when its focus is being merged', async () => {
    const f = await fixture();
    const { record } = await f.recordFixture();
    const from = await record();
    const to = await record();
    const id = await f.start('start', from);
    const attempt = required(await f.engine.claim(f.workspaceId, id));
    const settlement = await inWorkspace(f.sql, f.workspaceId, async (tx) => {
      await lockSchemaShared(tx, f.workspaceId);
      await lockJobConfiguration(tx, f.workspaceId);
      const [connection] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
      await tx`select id from records where id in (${from},${to}) order by id for update`;
      const reportResult = f.engine
        .settle(attempt.lease, {
          ...report,
          ending: { kind: 'ask', question: 'Proceed?' },
        })
        .then(
          () => 'settled',
          (error: { code?: string }) => error.code,
        );
      await vi.waitFor(async () => {
        const [blocked] = await f.owner<{ waiting: boolean }[]>`select exists (
          select 1 from pg_stat_activity where ${required(connection).pid}=any(pg_blocking_pids(pid))
        ) as waiting`;
        expect(blocked?.waiting).toBe(true);
      });
      await moveJobsForRecord(tx, f.workspaceId, from, to);
      return { reportResult };
    });
    expect(await settlement.reportResult).toBe('stale_lease');
    const recovered = required(await f.engine.claim(f.workspaceId, id));
    expect(recovered.run).toMatchObject({ id: attempt.run.id, focus_at_claim: to });
  });

  it('keeps stable intents across attempts and bars new effects after Stop', async () => {
    const f = await fixture();
    const id = await f.start();
    const run = required(await f.engine.claim(f.workspaceId, id));
    const reserve = (lease = run.lease, input = modelAction) =>
      inWorkspace(f.sql, f.workspaceId, (tx) => reserveJobAction(tx, lease, input));
    const [a, b] = await Promise.all([reserve(), reserve()]);
    expect(a.id).toBe(b.id);
    await expect(
      reserve(run.lease, { ...modelAction, input: { text: 'changed' } }),
    ).rejects.toMatchObject({ code: 'intent_conflict' });
    const leaseResult = await f.engine.fail(run.lease, 'runner_timeout');
    expect(leaseResult.retrying).toBe(true);
    const recovered = required(await f.engine.claim(f.workspaceId, id));
    expect((await reserve(recovered.lease)).id).toBe(a.id);
    await f.jobs.stop(f.caller, id);
    await expect(reserve(recovered.lease)).rejects.toMatchObject({ code: 'stale_lease' });
  });

  it('keeps the code and message of the refused call that ended a run', async () => {
    const f = await fixture();
    const id = await f.start();
    const run = required(await f.engine.claim(f.workspaceId, id));
    const refused = await inWorkspace(f.sql, f.workspaceId, (tx) =>
      reserveJobAction(tx, run.lease, {
        ...modelAction,
        intent: { scope: 'batch', step: 'undeclared', item: 'first' },
      }),
    ).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'invalid_intent' });
    const { code, message } = refused as AppError;
    await f.engine.fail(run.lease, code, message);
    const { items } = await new JobReads(f.sql).runs(f.caller, id, { limit: 10 });
    expect(items).toEqual([expect.objectContaining({ failureCode: code, logLine: message })]);
  });

  it('serializes Stop with effect admission and leaves a consistent ledger', async () => {
    const f = await fixture();
    const id = await f.start();
    const run = required(await f.engine.claim(f.workspaceId, id));
    const [admission, stop] = await Promise.allSettled([
      inWorkspace(f.sql, f.workspaceId, (tx) => reserveJobAction(tx, run.lease, modelAction)),
      f.jobs.stop(f.caller, id),
    ]);
    expect(stop.status).toBe('fulfilled');
    const actions = await f.owner`select status from job_actions where job_id=${id}`;
    if (admission.status === 'fulfilled') expect(actions).toEqual([{ status: 'failed' }]);
    else {
      expect(admission.reason).toMatchObject({ code: 'stale_lease' });
      expect(actions).toEqual([]);
    }
  });

  it('routes only the latest missed tick', async () => {
    const f = await fixture(4, 0, true);
    // The latest weekly tick is already past its delivery jitter, even when
    // this test starts at the same minute as a real schedule tick.
    const previousWeekday = (new Date().getUTCDay() + 6) % 7;
    const trigger = required(
      await f.jobs.createTrigger(f.caller, f.plan.id, {
        expectedVersionId: f.version.id,
        mode: 'start',
        source: { kind: 'schedule', cron: `0 9 * * ${previousWeekday}` },
      }),
    );
    await f.owner`update job_triggers set next_tick_at=clock_timestamp()-interval '5 weeks',due_at=clock_timestamp()-interval '5 weeks' where id=${String(trigger.id)}`;
    await Promise.all([
      f.jobs.sources.process(f.workspaceId),
      f.jobs.sources.process(f.workspaceId),
    ]);
    const receipts =
      await f.owner`select source_id from job_delivery_receipts where plan_id=${f.plan.id} and source_kind='schedule'`;
    expect(receipts).toHaveLength(1);
    expect(Date.now() - Date.parse(String(receipts[0]?.source_id))).toBeLessThan(8 * 86400000);
  });

  it('discovers generic event work with zero jobs and with a parked listener', async () => {
    const f = await fixture(4, 0, true);
    const { record } = await f.recordFixture();
    const focus = await record();
    const conversation = await inWorkspace(f.sql, f.workspaceId, async (tx) => {
      await lockSchemaShared(tx, f.workspaceId);
      return required((await getSchema(tx, f.workspaceId)).objectsByName.get('conversation'));
    });
    await f.jobs.createTrigger(f.caller, f.plan.id, {
      expectedVersionId: f.version.id,
      mode: 'wake',
      source: { kind: 'record_event', objectTypeId: conversation.id },
    });
    const executor = db.connect({ role: 'retainer_executor' });
    const due = () => discoverJobWorkspaces(executor, 1000);
    expect(await due()).not.toContain(f.workspaceId);

    await logEventFor(f.sql, f.caller, {
      type: 'conversation',
      channel: 'api',
      occurredAt: new Date().toISOString(),
      title: 'Conversation before any job exists',
      fields: {},
      participants: [],
      about: [focus],
    });
    expect(await f.owner`select id from jobs where workspace_id=${f.workspaceId}`).toEqual([]);
    expect(await due()).toContain(f.workspaceId);
    expect(await f.jobs.sources.process(f.workspaceId)).toBe(1);
    expect(await due()).not.toContain(f.workspaceId);

    const jobId = await f.start('wait-for-event', focus);
    const run = required(await f.engine.claim(f.workspaceId, jobId));
    await f.engine.settle(run.lease, { ...report, ending: { kind: 'wait' } });
    await f.jobs.pause(f.caller, f.plan.id, f.version.id, true);

    expect(await due()).not.toContain(f.workspaceId);

    const event = await logEventFor(f.sql, f.caller, {
      type: 'conversation',
      channel: 'api',
      occurredAt: new Date().toISOString(),
      title: 'Follow-up conversation',
      fields: {},
      participants: [],
      about: [focus],
    });
    expect(await f.engine.claim(f.workspaceId, jobId)).toBeNull();
    expect(await due()).toContain(f.workspaceId);

    expect(await f.jobs.sources.process(f.workspaceId)).toBe(1);
    expect(await f.engine.claim(f.workspaceId, jobId)).toBeNull();
    expect(await due()).not.toContain(f.workspaceId);
    const gmailEvent = await logEventFor(f.sql, f.caller, {
      type: 'conversation',
      channel: 'gmail',
      occurredAt: new Date().toISOString(),
      title: 'New Gmail thread during the pause',
      fields: {},
      participants: [],
      about: [focus],
    });
    await inWorkspace(f.sql, f.workspaceId, (tx) =>
      routeJobGmailMessage(tx, f.workspaceId, {
        connectionId: randomUUID(),
        messageId: 'first-message',
        threadId: 'new-thread',
        eventId: gmailEvent.id,
        objectTypeId: conversation.id,
        linkedRecordIds: [focus],
        owner: undefined,
      }),
    );
    expect(await f.jobs.sources.process(f.workspaceId)).toBe(0);
    expect(await f.engine.claim(f.workspaceId, jobId)).toBeNull();
    await f.jobs.pause(f.caller, f.plan.id, f.version.id, false);
    const wake = required(await f.engine.claim(f.workspaceId, jobId));
    expect(wake.deliveries.map(({ kind, payload }) => ({ kind, payload }))).toEqual([
      { kind: 'event', payload: { recordId: event.id } },
      { kind: 'event', payload: { recordId: gmailEvent.id } },
    ]);
    await f.engine.settle(wake.lease, report);
    expect(await due()).not.toContain(f.workspaceId);
  });

  it('takes the same advisory lock for provider claims and existing Gmail imports', async () => {
    const { sql, workspaceId } = await fixture();
    const identity = { provider: 'gmail', accountId: randomUUID(), providerThreadId: 'thread' };
    await inWorkspace(sql, workspaceId, async (tx) => {
      const locks = () => tx<{ classid: string; objid: string }[]>`
        select classid::text,objid::text from pg_locks where locktype='advisory' and pid=pg_backend_pid()
        order by classid,objid`;
      await lockJobThread(tx, workspaceId, identity);
      const claimed = await locks();
      expect(claimed).toHaveLength(1);
      await lockThread(
        tx,
        workspaceId,
        identity.provider,
        identity.accountId,
        identity.providerThreadId,
      );
      expect(await locks()).toEqual(claimed);
      await lockJobThread(tx, workspaceId, { ...identity, accountId: randomUUID() });
      expect(await locks()).toHaveLength(2);
    });
  });

  it('charges one concurrent send, fences lost dispatch and permits late provider evidence', async () => {
    const f = await fixture(4, 1);
    const id = await f.start();
    const { binding, request } = await sandboxTool(f, id);
    const run = required(await f.engine.claim(f.workspaceId, id));
    const reserve = (item: string) =>
      inWorkspace(f.sql, f.workspaceId, (tx) =>
        reserveJobAction(tx, run.lease, { ...request, intent: { ...request.intent, item } }),
      );
    const reservations = await Promise.allSettled([reserve('one'), reserve('two')]);
    const action = required(reservations.find((item) => item.status === 'fulfilled')).value;
    expect(reservations.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    const submissions = await Promise.all([
      dispatch(f, run, action.id, required(binding.connectionId)),
      dispatch(f, run, action.id, required(binding.connectionId)),
    ]);
    const winner = required(submissions.find(({ dispatchGranted }) => dispatchGranted));
    expect(submissions.filter(({ dispatchGranted }) => dispatchGranted)).toHaveLength(1);
    await f.jobs.stop(f.caller, id);
    const [before] = await f.owner`select status from job_actions where id=${action.id}`;
    expect(before?.status).toBe('unknown');
    const updated = await inWorkspace(f.sql, f.workspaceId, (tx) =>
      resolveJobAction(tx, f.workspaceId, action.id, required(winner.dispatch_nonce), {
        status: 'done',
        providerMessageId: 'mail',
        providerThreadId: 'thread',
      }),
    );
    expect(updated.status).toBe('done');
    expect((await f.jobs.get(f.caller, id)).state).toBe('stopped');
  });

  it('refuses new action admission after a member downgrade', async () => {
    const f = await fixture();
    const id = await f.start();
    const run = required(await f.engine.claim(f.workspaceId, id));
    await setRole(f, 'viewer');
    await expect(
      inWorkspace(f.sql, f.workspaceId, (tx) => admitJob(tx, run.lease)),
    ).rejects.toMatchObject({ code: 'job_authority_lost' });
    expect((await f.engine.fail(run.lease, 'job_authority_lost')).state).toBe('waiting');
    expect((await f.jobs.get(f.caller, id)).state_reason).toBe('job_authority_lost');
  });

  it('keeps sending after its extension upgrades to a new release', async () => {
    const f = await fixture();
    const id = await f.start();
    const { binding, request } = await sandboxTool(f, id);
    // An automatic upgrade moves the installation; the approved binding still names the old release.
    await f.owner`update extension_installations set release_digest='next-release',version='1.0.1'
      where id=${binding.installationId}`;
    const run = required(await f.engine.claim(f.workspaceId, id));
    const admission = await inWorkspace(f.sql, f.workspaceId, (tx) =>
      admitJob(tx, run.lease, request.operation),
    );
    expect(admission.account?.installationId).toBe(binding.installationId);
    const action = await inWorkspace(f.sql, f.workspaceId, (tx) =>
      reserveJobAction(tx, run.lease, request),
    );
    expect(
      (await dispatch(f, run, action.id, required(binding.connectionId))).dispatchGranted,
    ).toBe(true);
    expect((await f.jobs.get(f.caller, id)).failing_since).toBeNull();
  });

  it('orders a provider dispatch against connection revocation', async () => {
    const f = await fixture();
    const id = await f.start();
    const { binding, request } = await sandboxTool(f, id);
    const run = required(await f.engine.claim(f.workspaceId, id));
    const action = await inWorkspace(f.sql, f.workspaceId, (tx) =>
      reserveJobAction(tx, run.lease, request),
    );
    await inWorkspace(f.sql, f.workspaceId, (tx) =>
      claimJobThread(tx, run.lease, action.id, {
        provider: 'gmail',
        accountId: required(binding.connectionId),
        providerThreadId: 'thread',
      }),
    );
    const send = () =>
      inWorkspace(f.sql, f.workspaceId, (tx) =>
        submitJobAction(tx, run.lease, action.id, { providerDraftId: 'draft' }),
      );
    const [submitted, revoked] = await Promise.allSettled([
      send(),
      inWorkspace(f.owner, f.workspaceId, async (tx) => {
        await lockSchemaShared(tx, f.workspaceId);
        await lockExtension(tx, f.workspaceId, binding.registrationId);
        await tx`update extension_connections set generation=generation+1,state='disconnected' where id=${binding.connectionId}`;
      }),
    ]);
    expect(revoked.status).toBe('fulfilled');
    if (submitted.status === 'fulfilled') expect(submitted.value.dispatchGranted).toBe(true);
    else expect(submitted.reason).toMatchObject({ code: 'job_authority_lost' });
    await expect(send()).rejects.toMatchObject({ code: 'job_authority_lost' });
  });

  it('captures two occurrences before dispatch and holds the historical plan version', async () => {
    const f = await fixture(4, 0, true);
    const { type, stage, record } = await f.recordFixture();
    const focus = await record();
    await f.jobs.createTrigger(f.caller, f.plan.id, {
      expectedVersionId: f.version.id,
      mode: 'start',
      keyMode: 'occurrence',
      source: {
        kind: 'record_change',
        objectTypeId: type,
        operation: 'update',
        fieldKey: stage,
        enteredValue: 'done',
      },
    });
    const change = (before: string, after: string) =>
      inWorkspace(f.sql, f.workspaceId, async (tx) => {
        await lockJobConfiguration(tx, f.workspaceId);
        await captureJobTransitions(tx, f.workspaceId, [
          {
            recordId: focus,
            objectTypeId: type,
            operation: 'update',
            before: { [stage]: before },
            after: { [stage]: after },
            cause: [],
            causeDepth: 0,
          },
        ]);
      });
    await change('open', 'done');
    await change('done', 'open');
    await change('open', 'done');
    const next: JobVersion = await activate(f);
    await Promise.all([
      f.jobs.sources.process(f.workspaceId),
      f.jobs.sources.process(f.workspaceId),
    ]);
    const rows = await f.owner`select version_id from jobs where plan_id=${f.plan.id}`;
    expect(rows).toEqual([{ version_id: f.version.id }, { version_id: f.version.id }]);
  });

  it('drains captured changes after archive without creating new jobs', async () => {
    const f = await fixture(4, 0, true);
    const { type, stage, record } = await f.recordFixture();
    const existing = await record();
    const fresh = await record();
    await f.jobs.createTrigger(f.caller, f.plan.id, {
      expectedVersionId: f.version.id,
      mode: 'start',
      keyMode: 'record',
      source: {
        kind: 'record_change',
        objectTypeId: type,
        operation: 'update',
        fieldKey: stage,
        enteredValue: 'done',
      },
    });
    const id = await f.start('start-existing', existing);
    await inWorkspace(f.sql, f.workspaceId, async (tx) => {
      await lockJobConfiguration(tx, f.workspaceId);
      await captureJobTransitions(
        tx,
        f.workspaceId,
        [existing, fresh].map((recordId) => ({
          recordId,
          objectTypeId: type,
          operation: 'update',
          before: { [stage]: 'open' },
          after: { [stage]: 'done' },
          cause: [],
          causeDepth: 0,
        })),
      );
    });
    const { archive, dispatch } = await inWorkspace(f.owner, f.workspaceId, async (tx) => {
      await lockJobConfiguration(tx, f.workspaceId, true);
      const [blocker] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
      const waitForBlocked = (count: number) =>
        vi.waitFor(async () => {
          const [locks] = await f.owner<{ count: number }[]>`select count(*)::int
            from pg_stat_activity where ${required(blocker).pid}=any(pg_blocking_pids(pid))`;
          expect(locks?.count).toBe(count);
        });
      const archive = f.jobs.archive(f.caller, f.plan.id);
      await waitForBlocked(1);
      const dispatch = f.jobs.sources.process(f.workspaceId);
      await waitForBlocked(2);
      return { archive, dispatch };
    });
    expect(await archive).toMatchObject({ status: 'archived' });
    expect(await dispatch).toBe(2);
    expect(await f.jobs.sources.process(f.workspaceId)).toBe(0);
    expect(await f.owner`select id from jobs where plan_id=${f.plan.id}`).toEqual([{ id }]);
    expect(
      await f.owner`select disposition from job_delivery_receipts where plan_id=${f.plan.id}
      and source_kind='record_change' order by disposition`,
    ).toEqual([{ disposition: 'delivered' }, { disposition: 'ignored' }]);
  });

  it('requires the active version to carry an approval before capturing a transition', async () => {
    const f = await fixture(4, 0, true);
    const { type, stage, record } = await f.recordFixture();
    const focus = await record();
    await f.jobs.createTrigger(f.caller, f.plan.id, {
      expectedVersionId: f.version.id,
      mode: 'start',
      keyMode: 'occurrence',
      source: {
        kind: 'record_change',
        objectTypeId: type,
        operation: 'update',
        fieldKey: stage,
        enteredValue: 'done',
      },
    });
    const draft = await f.writeVersion();
    // Deliberately point at a validated draft to exercise the persistence guard.
    await inWorkspace(f.owner, f.workspaceId, async (tx) => {
      await lockJobConfiguration(tx, f.workspaceId, true);
      await tx`update job_plans set active_version_id=${draft.id} where id=${f.plan.id}`;
    });
    await inWorkspace(f.sql, f.workspaceId, async (tx) => {
      await lockSchemaShared(tx, f.workspaceId);
      await lockJobConfiguration(tx, f.workspaceId);
      await captureJobTransitions(tx, f.workspaceId, [
        {
          recordId: focus,
          objectTypeId: type,
          operation: 'update',
          before: { [stage]: 'todo' },
          after: { [stage]: 'done' },
          cause: [],
          causeDepth: 0,
        },
      ]);
    });
    expect(
      await f.owner`select id from job_trigger_occurrences where plan_id=${f.plan.id}`,
    ).toEqual([]);
  });

  it('routes one receipt to its recipients, stops a merge collision and fences a deleted focus', async () => {
    const f = await fixture(4, 0, true);
    const { record } = await f.recordFixture();
    const from = await record(),
      to = await record();
    const incoming = await f.start('from', from),
      survivor = await f.start('to', to);
    const delivery = () =>
      inWorkspace(f.sql, f.workspaceId, (tx) =>
        routeJobDelivery(tx, f.workspaceId, {
          planId: f.plan.id,
          sourceKind: 'gmail',
          sourceScope: 'gmail/account',
          sourceId: 'message',
          kind: 'event',
          payload: { recordId: from },
          jobIds: [incoming, survivor],
        }),
      );
    const receipts = await Promise.all([delivery(), delivery()]);
    expect(receipts[0]?.id).toBe(receipts[1]?.id);
    const rows =
      await f.owner`select job_id from job_inbox where receipt_id=${receipts[0]?.id ?? null}`;
    expect(rows).toHaveLength(2);
    await inWorkspace(f.sql, f.workspaceId, (tx) => moveJobsForRecord(tx, f.workspaceId, from, to));
    expect((await f.jobs.get(f.caller, incoming)).state_reason).toBe(
      'focus_merged_into_active_job',
    );
    const run = required(await f.engine.claim(f.workspaceId, survivor));
    await inWorkspace(f.sql, f.workspaceId, (tx) => stopJobsForRecords(tx, f.workspaceId, [to]));
    await expect(f.engine.settle(run.lease, report)).rejects.toMatchObject({ code: 'stale_lease' });
  });
});

it('tells each run’s story: what woke it, the actions it asked for and how it ended', async () => {
  const f = await fixture();
  const reads = new JobReads(f.sql);
  const jobId = await f.start('story');
  const first = required(await f.engine.claim(f.workspaceId, jobId));
  const action = await inWorkspace(f.sql, f.workspaceId, (tx) =>
    reserveJobAction(tx, first.lease, modelAction),
  );
  await f.engine.settle(first.lease, {
    ...report,
    ending: { kind: 'wait', next: { delayMs: 3_600_000, reason: 'No answer yet' } },
  });
  const waiting = await reads.job(f.caller, jobId);
  expect(waiting.timer?.reason).toBe('No answer yet');
  expect((await reads.listJobs(f.caller, { limit: 10 })).items[0]).toMatchObject({
    id: jobId,
    timer: { reason: 'No answer yet' },
    endedAt: null,
  });
  expect((await reads.listJobs(f.caller, { limit: 10, planKind: 'one_off' })).items).toHaveLength(
    1,
  );
  expect((await reads.listJobs(f.caller, { limit: 10, planKind: 'shared' })).items).toEqual([]);
  expect((await reads.listJobs(f.caller, { limit: 10, ended: false })).items).toHaveLength(1);
  expect((await reads.listPlans(f.caller, { limit: 10, kind: 'shared' })).items).toEqual([]);
  expect((await reads.listPlans(f.caller, { limit: 10, kind: 'one_off' })).items).toHaveLength(1);
  expect((await reads.listJobs(f.caller, { limit: 10, ended: true })).items).toEqual([]);
  await f.jobs.note(f.caller, jobId, 'She called back', 'story-note');
  const second = required(await f.engine.claim(f.workspaceId, jobId));
  await f.engine.settle(second.lease, report);

  const runs = (await reads.runs(f.caller, jobId, { limit: 10 })).items;
  expect(
    runs.map(({ number, woke, ending, settledState }) => ({ number, woke, ending, settledState })),
  ).toEqual([
    {
      number: 2,
      woke: [{ kind: 'note', source: null }],
      ending: { kind: 'finish', outcome: 'done' },
      settledState: 'done',
    },
    {
      number: 1,
      woke: [{ kind: 'start', source: 'manual_start' }],
      ending: { kind: 'wait', next: { at: expect.any(String), reason: 'No answer yet' } },
      settledState: 'waiting',
    },
  ]);
  const [settled] = await f.owner<{ finished_at: Date }[]>`
    select finished_at from job_runs where id=${first.run.id}`;
  const wait = runs[1]?.ending;
  expect(wait?.kind === 'wait' && wait.next?.at).toBe(
    new Date(required(settled).finished_at.getTime() + 3_600_000).toISOString(),
  );
  expect((await reads.actions(f.caller, jobId, { limit: 10 })).items).toEqual([
    expect.objectContaining({ id: action.id, runId: first.run.id, effectClass: 'read' }),
  ]);
  expect(await reads.job(f.caller, jobId)).toMatchObject({ state: 'done', timer: null });
  expect((await reads.listJobs(f.caller, { limit: 10, ended: true })).items).toHaveLength(1);
});

it('shows settled outcomes to readers of the Job and keeps them through a record merge', async () => {
  const f = await fixture();
  const make = await f.recordFixture();
  const id = await make.record();
  const jobId = await f.start('follow-up', id);
  const run = required(await f.engine.claim(f.workspaceId, jobId));
  const activity = (caller: Caller, recordId = id) =>
    withRead(f.sql, caller, (tx, schema) =>
      recordActivity(tx, schema, caller, recordId, { types: ['job'], limit: 10, q: 'done' }, true),
    );
  expect((await activity(f.caller)).items).toEqual([]);
  await f.engine.settle(run.lease, report);
  const outcome = [
    { kind: 'job', job: { id: jobId, name: 'Proceed' }, summary: 'done', state: 'done' },
  ];
  expect((await activity(f.caller)).items).toMatchObject(outcome);
  expect((await activity(f.other)).items).toEqual([]);
  const survivor = await make.record();
  await mergeRecord(f.sql, f.caller, survivor, { recordId: id });
  expect((await activity(f.caller, survivor)).items).toMatchObject(outcome);
  expect((await activity(f.other, survivor)).items).toEqual([]);
});

describe('a job whose run failed', () => {
  const row = async (f: Fixture, id: string) =>
    required(
      (
        await f.owner<
          {
            state: string;
            state_reason: string | null;
            failing_since: Date | null;
            failure_streak: number;
            runs_started: number;
            timer_reason: string | null;
            retry_minutes: number | null;
          }[]
        >`select state,state_reason,failing_since,failure_streak,runs_started,timer_reason,
          round(extract(epoch from next_run_at-clock_timestamp())/60)::int as retry_minutes
          from jobs where id=${id}`
      )[0],
    );
  /** Claims a due job and fails every attempt of its run. */
  async function failRun(f: Fixture, id: string, code = 'runner_crashed') {
    for (;;) {
      const run = required(await f.engine.claim(f.workspaceId, id));
      const result = await f.engine.fail(run.lease, code);
      if (!result.retrying) return { run, result };
    }
  }
  /** Moves the job's clock: as if this many minutes had passed since it failed. */
  const pass = (f: Fixture, id: string, minutes: number) =>
    f.owner`update jobs set next_run_at=next_run_at-${minutes}*interval '1 minute',
      retry_after=retry_after-${minutes}*interval '1 minute' where id=${id}`;
  const waitReport = {
    ...report,
    ending: { kind: 'wait' as const, next: { delayMs: 3_600_000, reason: 'check back' } },
  };

  it('stays live, tries again by itself with growing waits, and clears once a run succeeds', async () => {
    const f = await fixture(2);
    const id = await f.start();
    const reads = new JobReads(f.sql);
    // More failed runs than the job's run limit: only settled runs count toward it.
    let since: Date | undefined;
    for (const [failed, minutes] of [5, 10, 20, 40].entries()) {
      const { result } = await failRun(f, id);
      expect(result.state).toBe('waiting');
      const job = await row(f, id);
      expect(job).toMatchObject({
        state: 'waiting',
        state_reason: 'runner_crashed',
        failure_streak: failed + 1,
        runs_started: failed + 1,
        retry_minutes: minutes,
      });
      since ??= required(job.failing_since);
      expect(job.failing_since).toEqual(since);
      expect(await f.engine.claim(f.workspaceId, id)).toBeNull();
      await pass(f, id, minutes);
    }
    expect(await reads.job(f.caller, id)).toMatchObject({
      state: 'waiting',
      stateReason: null,
      error: {
        code: 'runner_crashed',
        since: required(since).toISOString(),
        failedRuns: 4,
        nextTryAt: expect.any(String),
      },
      runsUsed: 0,
    });

    const run = required(await f.engine.claim(f.workspaceId, id));
    expect(run.run).toMatchObject({ number: 5, final_reason: null });
    expect(run.deliveries.map(({ kind }) => kind)).toEqual(['start']);
    await f.engine.settle(run.lease, waitReport);
    expect(await row(f, id)).toMatchObject({
      state: 'waiting',
      state_reason: null,
      failing_since: null,
      failure_streak: 0,
      timer_reason: 'check back',
    });
    expect(await reads.job(f.caller, id)).toMatchObject({ error: null, runsUsed: 1 });
  });

  it('caps the wait at six hours, and never waits past the end of the job', async () => {
    const f = await fixture();
    const id = await f.start();
    await f.owner`update jobs set failure_streak=30,state_reason='run_failed',failing_since=now()
      where id=${id}`;
    await failRun(f, id);
    expect((await row(f, id)).retry_minutes).toBe(360);
    await pass(f, id, 360);
    await f.owner`update jobs set expires_at=clock_timestamp()+interval '2 hours' where id=${id}`;
    await failRun(f, id);
    expect((await row(f, id)).retry_minutes).toBe(120);
  });

  it('keeps its timer and its open question', async () => {
    const f = await fixture();
    const id = await f.start();
    const run = required(await f.engine.claim(f.workspaceId, id));
    await f.engine.settle(run.lease, {
      ...report,
      ending: {
        kind: 'ask',
        question: 'Call them?',
        next: { delayMs: 3_600_000, reason: 'remind' },
      },
    });
    await f.jobs.note(f.caller, id, 'news', 'news');
    expect((await failRun(f, id)).result.state).toBe('needs_you');
    expect(await row(f, id)).toMatchObject({
      state: 'needs_you',
      timer_reason: 'remind',
      state_reason: 'runner_crashed',
    });
    expect(await f.owner`select closed_at from job_questions where job_id=${id}`).toEqual([
      { closed_at: null },
    ]);
  });

  it('wakes early for deliveries, tries a burst of them once and keeps their order', async () => {
    const f = await fixture(1);
    const id = await f.start();
    await failRun(f, id);
    await Promise.all(['one', 'two', 'three'].map((text) => f.jobs.note(f.caller, id, text, text)));
    expect((await row(f, id)).retry_minutes).toBe(1);
    expect(await f.engine.claim(f.workspaceId, id)).toBeNull();
    await pass(f, id, 1);
    const seen = await f.owner<{ id: string }[]>`select id from job_inbox where job_id=${id}
      order by seq`;
    expect(seen).toHaveLength(4);
    const { run } = await failRun(f, id);
    expect(run.deliveries.map((delivery) => delivery.id)).toEqual(seen.map((item) => item.id));
    // The burst was one try, and none of it was lost: the wait now grows again.
    expect(await row(f, id)).toMatchObject({ failure_streak: 2, retry_minutes: 10 });
    await f.jobs.note(f.caller, id, 'four', 'four');
    expect((await row(f, id)).retry_minutes).toBe(2);
    await pass(f, id, 2);
    const last = required(await f.engine.claim(f.workspaceId, id));
    expect(last.deliveries.slice(0, 4).map((delivery) => delivery.id)).toEqual(
      seen.map((item) => item.id),
    );
    expect(last.deliveries).toHaveLength(5);
    expect((await f.engine.settle(last.lease, report)).state).toBe('done');
  });

  it('brings the next try forward for a delivery that arrived while the run was failing', async () => {
    const f = await fixture();
    const id = await f.start();
    const run = required(await f.engine.claim(f.workspaceId, id));
    await f.jobs.note(f.caller, id, 'during', 'during');
    await f.engine.fail(run.lease, 'runner_crashed');
    await failRun(f, id);
    expect((await row(f, id)).retry_minutes).toBe(1);
  });

  it('tries again at once on a new plan version', async () => {
    const f = await fixture(4, 0, true);
    const id = await f.start();
    await failRun(f, id);
    expect(await f.engine.claim(f.workspaceId, id)).toBeNull();
    const next = await activate(f);
    const run = required(await f.engine.claim(f.workspaceId, id));
    expect(run.version.id).toBe(next.id);
    expect(run.deliveries.map(({ kind }) => kind)).toEqual(['start']);
    expect((await f.engine.settle(run.lease, report)).state).toBe('done');
  });

  it('is claimed once when a delivery, a new version and two workers arrive together', async () => {
    const f = await fixture(4, 0, true);
    const id = await f.start();
    await failRun(f, id);
    await pass(f, id, 5);
    const claims = await Promise.all([
      f.engine.claim(f.workspaceId, id),
      f.engine.claim(f.workspaceId, id),
      f.jobs.note(f.caller, id, 'news', 'news').then(() => null),
      activate(f).then(() => null),
      f.engine.claim(f.workspaceId, id),
    ]);
    // Every claim may step aside for the approval; the job is then still there to claim.
    const won = claims.filter((claim) => claim !== null);
    expect(won.length).toBeLessThanOrEqual(1);
    const run = won[0] ?? required(await f.engine.claim(f.workspaceId, id));
    expect(
      await f.owner`select count(*)::int as open from job_runs where job_id=${id}
        and state in ('leased','retry_due')`,
    ).toEqual([{ open: 1 }]);
    await f.engine.settle(run.lease, waitReport);
    const [lost] = await f.owner<{ n: number }[]>`select count(*)::int as n from job_inbox
      where job_id=${id} and handled_at is null and run_id is not null`;
    expect(required(lost).n).toBe(0);
  });

  it('leaves a job alone when another worker dealt with it after it was picked', async () => {
    const f = await fixture(4, 0, true);
    const id = await f.start();
    const next = await activate(f);
    // The active version is one this job cannot move to: it acts for nobody.
    await f.owner`update jobs set authority=authority||'{"trigger":true}' where id=${id}`;
    await f.owner`update job_plan_versions set grant_ceiling=grant_ceiling-'triggerMember'
      where id=${next.id}`;
    const held = await holdLock(db, async (tx) => {
      await tx`select id from job_plans where id=${f.plan.id} for no key update`;
      await tx`update jobs set next_run_at=null where id=${id}`;
    });
    try {
      const claim = f.engine.claim(f.workspaceId, id);
      await lockWaiters(db, 1);
      await held.release();
      expect(await claim).toBeNull();
    } finally {
      await held.release();
    }
    expect(await row(f, id)).toMatchObject({
      state_reason: null,
      failing_since: null,
      retry_minutes: null,
    });
    // Once it is due, the same version does cost it its access.
    await f.owner`update jobs set next_run_at=clock_timestamp() where id=${id}`;
    expect(await f.engine.claim(f.workspaceId, id)).toBeNull();
    expect(await row(f, id)).toMatchObject({ state_reason: 'job_authority_lost' });
  });

  it('does not run without access, counts no failure for it, and resumes when it is back', async () => {
    const f = await fixture(1);
    const id = await f.start();
    await setRole(f, 'viewer');
    for (let look = 0; look < 3; look++) {
      expect(await f.engine.claim(f.workspaceId, id)).toBeNull();
      expect(await row(f, id)).toMatchObject({
        state: 'waiting',
        state_reason: 'job_authority_lost',
        failure_streak: 0,
        runs_started: 0,
        retry_minutes: 15,
      });
      await pass(f, id, 15);
    }
    expect(await f.owner`select id from job_runs where job_id=${id}`).toHaveLength(0);
    await setRole(f, 'admin');
    const run = required(await f.engine.claim(f.workspaceId, id));
    expect(run.deliveries.map(({ kind }) => kind)).toEqual(['start']);
    expect((await f.engine.settle(run.lease, report)).state).toBe('done');
    expect(await row(f, id)).toMatchObject({ state_reason: null, failing_since: null });
  });

  it('hands deliveries back when access is lost during a run, and clears the error with nothing left to do', async () => {
    const f = await fixture();
    const id = await f.start();
    const run = required(await f.engine.claim(f.workspaceId, id));
    await setRole(f, 'viewer');
    expect(await f.engine.settle(run.lease, report)).toMatchObject({ state: 'waiting' });
    expect(await f.owner`select kind,run_id,handled_at from job_inbox where job_id=${id}`).toEqual([
      { kind: 'start', run_id: null, handled_at: null },
    ]);
    await setRole(f, 'admin');
    await f.jobs.retry(f.caller, id);
    const again = required(await f.engine.claim(f.workspaceId, id));
    await f.engine.settle(again.lease, waitReport);

    // An idle job looked at while it had no access goes back to plain waiting.
    await f.owner`update jobs set state_reason='job_authority_lost',failing_since=now(),
      next_run_at=clock_timestamp() where id=${id}`;
    expect(await f.engine.claim(f.workspaceId, id)).toBeNull();
    expect(await row(f, id)).toMatchObject({
      state: 'waiting',
      state_reason: null,
      failing_since: null,
      retry_minutes: null,
      timer_reason: 'check back',
    });
  });

  it('retries now when a person asks, keeps the error until a run succeeds and refuses without access', async () => {
    const f = await fixture(4, 0, true);
    const id = await f.start();
    const healthy = await f.start('healthy');
    await expect(f.jobs.retry(f.caller, healthy)).rejects.toMatchObject({
      code: 'job_not_failing',
    });
    await failRun(f, id);
    await f.jobs.retry(f.caller, id);
    expect(await row(f, id)).toMatchObject({ failure_streak: 1, state_reason: 'runner_crashed' });
    const run = required(await f.engine.claim(f.workspaceId, id));
    await expect(f.jobs.retry(f.caller, id)).rejects.toMatchObject({ code: 'job_not_failing' });
    await f.engine.settle(run.lease, waitReport);
    expect((await row(f, id)).failing_since).toBeNull();
  });

  it('lists, filters and counts jobs with an error', async () => {
    const f = await fixture(4, 0, true);
    const failing = await f.start();
    const healthy = await f.start('healthy');
    await failRun(f, failing);
    const reads = new JobReads(f.sql);
    const ids = async (filter: { failing?: boolean }) =>
      (await reads.listJobs(f.caller, { planId: f.plan.id, limit: 10, ...filter })).items
        .map((job) => job.id)
        .sort();
    expect(await ids({ failing: true })).toEqual([failing]);
    expect(await ids({ failing: false })).toEqual([healthy]);
    expect(await ids({})).toEqual([failing, healthy].sort());
    expect(await f.jobs.planStats(f.caller, f.plan.id)).toMatchObject({
      live: { running: 1, waiting: 1, needs_you: 0 },
      failing: 1,
    });
  });

  it('says when it tries next: at its timer if that comes first, and not while its plan is paused', async () => {
    const f = await fixture(4, 0, true);
    const id = await f.start();
    await failRun(f, id);
    const next = async () => {
      const { error } = await new JobReads(f.sql).job(f.caller, id);
      const at = required(error).nextTryAt;
      return at && Math.round((Date.parse(at) - Date.now()) / 60_000);
    };
    expect(await next()).toBe(5);
    await f.owner`update jobs set timer_at=clock_timestamp()+interval '3 minutes',
      timer_reason='check back' where id=${id}`;
    expect(await next()).toBe(3);
    // A due timer still waits out the minute after the failure.
    await f.owner`update jobs set timer_at=clock_timestamp()-interval '1 minute' where id=${id}`;
    expect(await next()).toBe(1);
    await f.jobs.pause(f.caller, f.plan.id, f.version.id, true);
    expect(await next()).toBeNull();
  });

  it('counts a job once toward the pause of its plan, however often it fails', async () => {
    const f = await fixture(4, 0, true);
    const bad = await f.start('bad');
    const status = async () =>
      (
        await f.owner`select status,paused_reason,failed_streak from job_plans
        where id=${f.plan.id}`
      )[0];
    for (let run = 0; run < 7; run++) {
      await failRun(f, bad);
      await pass(f, bad, 360);
    }
    expect(await status()).toEqual({ status: 'active', paused_reason: null, failed_streak: 1 });
    for (let other = 2; other <= 5; other++) await failRun(f, await f.start(`other-${other}`));
    expect(await status()).toEqual({
      status: 'paused',
      paused_reason: 'failures',
      failed_streak: 5,
    });
  });

  it('expires when its last run for the time limit fails, and retries a last run for the run limit', async () => {
    const f = await fixture(1, 0, true);
    const id = await f.start();
    const { run } = await failRun(f, id);
    expect(run.run.final_reason).toBe('run_limit');
    expect(await row(f, id)).toMatchObject({ state: 'waiting', state_reason: 'runner_crashed' });
    await f.owner`update jobs set expires_at=clock_timestamp()-interval '1 second' where id=${id}`;
    await f.engine.tick(f.workspaceId);
    expect((await failRun(f, id)).result.state).toBe('expired');
    expect(await row(f, id)).toMatchObject({
      state: 'expired',
      state_reason: 'runner_crashed',
      failing_since: null,
    });
  });

  it('does not repeat a write or a send of the failed run', async () => {
    const f = await fixture();
    const id = await f.start();
    const { binding, request } = await sandboxTool(f, id);
    await f.owner`update job_plan_versions set intent_steps=intent_steps||
      '{"book":{"scope":"batch","operation":"book"}}' where id=${f.version.id}`;
    await f.owner`update jobs set authority=jsonb_set(authority,'{tools}',authority->'tools'||
      jsonb_build_array(authority->'tools'->0||'{"operation":"book","effectClass":"write"}')) where id=${id}`;
    const write = (at: string, item = 'visit'): JobActionRequest => ({
      intent: { scope: 'batch', step: 'book', item },
      operation: { kind: 'tool', operation: 'book' },
      input: { at },
    });
    const reserve = (run: ClaimedJobRun, asked: JobActionRequest) =>
      inWorkspace(f.sql, f.workspaceId, (tx) => reserveJobAction(tx, run.lease, asked));
    const first = required(await f.engine.claim(f.workspaceId, id));
    const book = async (run: ClaimedJobRun, asked: JobActionRequest) => {
      const action = await reserve(run, asked);
      const granted = await inWorkspace(f.sql, f.workspaceId, (tx) =>
        submitJobAction(tx, run.lease, action.id),
      );
      return inWorkspace(f.sql, f.workspaceId, (tx) =>
        resolveJobAction(tx, f.workspaceId, action.id, required(granted.dispatch_nonce), {
          status: 'done',
          result: {},
        }),
      );
    };
    const booked = await book(first, write('10:00'));
    const checkup = await book(first, write('10:00', 'checkup'));
    const sent = await reserve(first, request);
    await dispatch(f, first, sent.id, required(binding.connectionId));
    await f.engine.fail(first.lease, 'runner_crashed');
    await failRun(f, id);
    await pass(f, id, 5);

    const second = required(await f.engine.claim(f.workspaceId, id));
    expect(second.run.id).not.toBe(first.run.id);
    expect(await reserve(second, write('10:00'))).toMatchObject({ id: booked.id, status: 'done' });
    // The run's intent is now bound to that request, whichever of the two it asked first.
    await expect(reserve(second, write('11:00'))).rejects.toMatchObject({
      code: 'intent_conflict',
    });
    expect((await reserve(second, write('11:00', 'checkup'))).id).not.toBe(checkup.id);
    await expect(reserve(second, write('10:00', 'checkup'))).rejects.toMatchObject({
      code: 'intent_conflict',
    });
    // Another item is a new write, and a send without an answer stays unknown.
    expect((await reserve(second, write('10:00', 'second visit'))).id).not.toBe(booked.id);
    expect(await reserve(second, request)).toMatchObject({ id: sent.id, status: 'unknown' });
    await f.engine.settle(second.lease, waitReport);

    // After a run that succeeded, the same write is a new one again.
    await f.jobs.note(f.caller, id, 'again', 'again');
    const third = required(await f.engine.claim(f.workspaceId, id));
    expect((await reserve(third, write('10:00'))).id).not.toBe(booked.id);
  });
});
