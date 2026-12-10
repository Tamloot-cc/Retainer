import { randomUUID } from 'node:crypto';
import type { Actor } from '@retainer/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Caller } from '../../src/caller.js';
import { EXECUTOR_ROLE } from '../../src/config.js';
import { RUNTIME_ROLE, type Sql } from '../../src/db/client.js';
import { inWorkspace, type Tx, validateAtCommit } from '../../src/db/tx.js';
import { admitJob } from '../../src/job-runtime/authority.js';
import {
  createJob,
  lockJobConfiguration,
  lockPlanRouting,
  routeJobDelivery,
} from '../../src/job-runtime/delivery.js';
import { JobEngine } from '../../src/job-runtime/engine.js';
import type { JobAuthority, JobLimits } from '../../src/job-runtime/types.js';
import { JobSources } from '../../src/jobs/sources.js';
import { logEventFor } from '../../src/memory/service.js';
import {
  createRecord,
  deleteRecord,
  mergeRecord,
  patchRecord,
  readRecord,
  withWrite,
} from '../../src/records/service.js';
import { prepareValues } from '../../src/records/values.js';
import { lockRecord, objectOf, writeFields } from '../../src/records/write.js';
import { holdLock, lockWaiters, useTestDatabase } from '../helpers/db.js';
import { setupGmailEvidence } from '../helpers/gmail-evidence.js';
import { type Team, team } from '../helpers/people.js';

const db = useTestDatabase();
let sql: Sql;
let people: Team;
let caller: Caller;
const limits: JobLimits = { maxRuns: 10, maxDays: 7, maxSends: 0, runSeconds: 120 };
const system: Actor = { type: 'system', id: 'job-ingress-test' };

beforeAll(async () => {
  sql = db.connect({ role: RUNTIME_ROLE });
  people = await team(db);
  caller = {
    actor: { type: 'user', id: people.dana.id },
    workspaceId: people.workspaceId,
    scopes: ['read', 'write', 'admin'],
  };
});

async function plan(workspaceId = people.workspaceId) {
  const planId = randomUUID();
  const versionId = randomUUID();
  const authority: JobAuthority = {
    basis: 'shared_plan',
    trigger: true,
    principalUserId: people.dana.id,
    questionRecipientUserId: people.dana.id,
    scopes: ['read'],
    records: [],
    tools: [],
    model: false,
    accounts: [],
  };
  const ceiling = {
    records: [],
    model: false,
    tools: [],
    triggerMember: { userId: people.dana.id, accounts: [] },
  };
  await db.owner.begin(async (tx) => {
    await tx`insert into job_plans(id,workspace_id,kind,created_by) values(
      ${planId},${workspaceId},'shared',${tx.json(system)})`;
    await tx`insert into job_plan_versions(id,workspace_id,plan_id,number,name,goal,completion_criteria,
        source,source_digest,sdk_version,input_schema,intent_steps,grant_ceiling,limits,validation,
        consented_by,consent_digest,consented_at,approved_by,approved_at,created_by)
      values(${versionId},${workspaceId},${planId},1,'Follow up','Follow up','done','source','digest','1','{}','{}',
        ${tx.json(ceiling)},${tx.json(limits)},'{"status":"valid"}',
        ${people.dana.id},'consent',now(),${tx.json(system)},now(),${tx.json(system)})`;
    await tx`update job_plans set status='active',active_version_id=${versionId},
        feed_position=coalesce((select position from change_counters where workspace_id=${workspaceId}),0)
      where id=${planId}`;
  });
  return { planId, versionId, authority, workspaceId };
}

async function objectId(name: string, workspaceId = people.workspaceId) {
  const [row] = await db.owner<{ id: string }[]>`
    select id from object_types where workspace_id=${workspaceId} and name_singular=${name}`;
  if (!row) throw new Error(`test object ${name} missing`);
  return row.id;
}

async function trigger(
  owner: Awaited<ReturnType<typeof plan>>,
  source: {
    kind: string;
    objectTypeId?: string;
    operation?: string;
    fieldKey?: string;
    enteredValue?: string;
    cron?: string;
  },
  keyMode: 'record' | 'occurrence' | null,
  at: Date | null = null,
) {
  const id = randomUUID();
  await db.owner`insert into job_triggers(id,workspace_id,plan_id,mode,source_kind,source_spec,key_mode,
      after_position,next_tick_at,due_at,created_by)
    values(${id},${owner.workspaceId},${owner.planId},${keyMode ? 'start' : 'wake'},${source.kind},
      ${db.owner.json(source)},${keyMode},(select feed_position from job_plans where id=${owner.planId}),
      ${at},${at},${db.owner.json(system)})`;
  return id;
}

async function fixtureJob(
  owner: Awaited<ReturnType<typeof plan>>,
  recordId: string,
  keyMode: 'record' | 'occurrence' = 'record',
) {
  return inWorkspace(sql, owner.workspaceId, (tx) =>
    createJob(tx, owner.workspaceId, {
      ...owner,
      keyMode,
      focusRecordId: recordId,
      planKind: 'shared',
      input: {},
      limits,
      startedBy: system,
    }),
  );
}

describe('Jobs ingress against Postgres', () => {
  it('captures both transitions before dispatch, pins each approval, and deduplicates workers', async () => {
    const owner = await plan();
    const taskObject = await objectId('task');
    const field = await db.owner<{ key: string }[]>`
      select key from fields where object_type_id=${taskObject} and name='status'`;
    const fieldKey = field[0]?.key;
    if (!fieldKey) throw new Error('task status field missing');
    await trigger(
      owner,
      {
        kind: 'record_change',
        objectTypeId: taskObject,
        operation: 'update',
        fieldKey,
        enteredValue: 'done',
      },
      'occurrence',
    );
    const task = await createRecord(sql, caller, 'task', { title: 'Resolve', status: 'todo' });
    await patchRecord(sql, caller, task.id, { values: { status: 'done' } });
    await patchRecord(sql, caller, task.id, { values: { status: 'todo' } });

    const nextVersion = randomUUID();
    await db.owner`insert into job_plan_versions(id,workspace_id,plan_id,number,name,goal,completion_criteria,
          source,source_digest,sdk_version,input_schema,intent_steps,grant_ceiling,limits,validation,
          consented_by,consent_digest,consented_at,approved_by,approved_at,created_by)
        select ${nextVersion},workspace_id,plan_id,2,name,goal,completion_criteria,source,source_digest,sdk_version,
          input_schema,intent_steps,grant_ceiling,limits,validation,consented_by,consent_digest,
          consented_at,approved_by,now(),created_by from job_plan_versions where id=${owner.versionId}`;
    const approval = await holdLock(
      db,
      (tx) => lockJobConfiguration(tx, owner.workspaceId, true),
      (tx) => tx`update job_plans set active_version_id=${nextVersion} where id=${owner.planId}`,
    );
    const concurrentWrite = patchRecord(sql, caller, task.id, { values: { status: 'done' } });
    try {
      await lockWaiters(db, 1);
    } finally {
      await approval.release();
      await concurrentWrite;
    }
    await patchRecord(sql, caller, task.id, { values: { status: 'todo' } });

    await expect(
      withWrite(sql, caller, async (tx, context) => {
        const record = await lockRecord(tx, owner.workspaceId, task.id);
        const object = objectOf(context.schema, record);
        await writeFields(
          tx,
          context,
          object,
          record,
          prepareValues(object, { status: 'done' }, 'update'),
        );
        validateAtCommit(tx, async () => {
          const rows = await tx`select version_id from job_trigger_occurrences
            where plan_id=${owner.planId} order by captured_at,id`;
          expect(rows.map((row) => row.version_id)).toEqual([
            owner.versionId,
            nextVersion,
            nextVersion,
          ]);
          throw new Error('abort the record transaction after publication');
        });
      }),
    ).rejects.toThrow('abort the record transaction after publication');
    expect((await readRecord(sql, caller, task.id)).fields.status).toBe('todo');

    const occurrences = await db.owner<{ id: string; version_id: string }[]>`
      select id,version_id from job_trigger_occurrences where plan_id=${owner.planId} order by captured_at,id`;
    expect(occurrences.map((o) => o.version_id)).toEqual([owner.versionId, nextVersion]);
    const routing = await holdLock(db, (tx) =>
      lockPlanRouting(tx, owner.workspaceId, owner.planId),
    );
    const dispatch = Promise.all([
      new JobSources(sql).process(owner.workspaceId),
      new JobSources(sql).process(owner.workspaceId),
    ]);
    try {
      await lockWaiters(db, 2);
    } finally {
      await routing.release();
      await dispatch;
    }
    const outcomes = await dispatch;
    expect(outcomes.reduce((sum, count) => sum + count, 0)).toBe(2);
    const jobs = await db.owner`select version_id,focus_record_id from jobs
      where plan_id=${owner.planId} order by version_id`;
    expect(jobs).toEqual(
      [owner.versionId, nextVersion].sort().map((version_id) => ({
        version_id,
        focus_record_id: task.id,
      })),
    );
    const receipts = await db.owner`select source_id,disposition from job_delivery_receipts
      where plan_id=${owner.planId} order by source_id`;
    expect(receipts).toEqual(
      occurrences
        .map(({ id }) => id)
        .sort()
        .map((source_id) => ({
          source_id,
          disposition: 'started',
        })),
    );
  });

  it('publishes only the net transition of rapid edits in one record write', async () => {
    const owner = await plan();
    const taskObject = await objectId('task');
    const [field] = await db.owner<{ key: string }[]>`
      select key from fields where object_type_id=${taskObject} and name='status'`;
    if (!field) throw new Error('task status field missing');
    await trigger(
      owner,
      {
        kind: 'record_change',
        objectTypeId: taskObject,
        operation: 'update',
        fieldKey: field.key,
        enteredValue: 'done',
      },
      'occurrence',
    );
    const task = await createRecord(sql, caller, 'task', { title: 'Rapid edits', status: 'todo' });
    const [clock] = await db.owner<{ now: Date }[]>`select clock_timestamp() as now`;
    if (!clock) throw new Error('database clock missing');
    let observedAt = clock.now.getTime();
    const occurrences = (scope: Sql | Tx) => scope<{ version_id: string }[]>`
      select version_id from job_trigger_occurrences
      where plan_id=${owner.planId} and focus_record_id=${task.id}`;
    const update = (statuses: string[], expected: { version_id: string }[]) =>
      withWrite(sql, caller, async (tx, context) => {
        const record = await lockRecord(tx, owner.workspaceId, task.id);
        const object = objectOf(context.schema, record);
        for (const status of statuses) {
          const written = await writeFields(
            tx,
            context,
            object,
            record,
            prepareValues(object, { status }, 'update'),
            { observedAt: new Date(++observedAt) },
          );
          expect(written.status).toBe('applied');
        }
        validateAtCommit(tx, async () => {
          expect(await occurrences(tx)).toEqual(expected);
        });
      });

    await update(['done', 'todo'], []);
    expect(await occurrences(db.owner)).toEqual([]);
    const captured = [{ version_id: owner.versionId }];
    await update(['done', 'todo', 'done'], captured);
    expect(await occurrences(db.owner)).toEqual(captured);
    await new JobSources(sql).process(owner.workspaceId);
    const jobs = await db.owner`select version_id from jobs where plan_id=${owner.planId}`;
    expect(jobs).toEqual(captured);
  });

  it('fires only the latest nominal schedule tick when two workers race after an outage', async () => {
    const owner = await plan();
    const [clock] = await db.owner<{ latest: Date }[]>`
      select date_trunc('minute',clock_timestamp()-interval '30 minutes') as latest`;
    if (!clock) throw new Error('database clock missing');
    const first = new Date(clock.latest.getTime() - 24 * 60 * 60 * 1000);
    const id = await trigger(
      owner,
      { kind: 'schedule', cron: `${clock.latest.getUTCMinutes()} * * * *` },
      'occurrence',
      first,
    );
    const outcomes = await Promise.all([
      new JobSources(sql).process(owner.workspaceId),
      new JobSources(sql).process(owner.workspaceId),
    ]);
    const [receipt] = await db.owner`
      select source_id from job_delivery_receipts where plan_id=${owner.planId}`;
    expect(receipt?.source_id).toBe(clock.latest.toISOString());
    expect(outcomes.reduce((sum, count) => sum + count, 0)).toBe(1);
    const [stored] = await db.owner<
      { next_tick_at: Date }[]
    >`select next_tick_at from job_triggers where id=${id}`;
    expect(stored?.next_tick_at.getTime()).toBe(clock.latest.getTime() + 60 * 60 * 1000);
  });

  it('routes a generic record event once to each live listener on the merged focus', async () => {
    const owner = await plan();
    const person = await createRecord(sql, caller, 'person', { name: 'Tim' });
    const alias = await createRecord(sql, caller, 'person', { name: 'Tim F' });
    const jobs = await Promise.all([
      fixtureJob(owner, person.id, 'occurrence'),
      fixtureJob(owner, person.id, 'occurrence'),
    ]);
    await trigger(
      owner,
      { kind: 'record_event', objectTypeId: await objectId('conversation') },
      null,
    );
    const event = await logEventFor(sql, caller, {
      type: 'conversation',
      channel: 'zoom',
      occurredAt: new Date().toISOString(),
      title: 'Follow up',
      fields: {},
      participants: [{ recordId: alias.id }],
      about: [],
    });
    await mergeRecord(sql, caller, person.id, { recordId: alias.id });
    await Promise.all([
      new JobSources(sql).process(owner.workspaceId),
      new JobSources(sql).process(owner.workspaceId),
    ]);
    const rows = await db.owner<{ job_id: string; payload: { recordId: string } }[]>`
      select job_id,payload from job_inbox where plan_id=${owner.planId} and kind='event' order by job_id`;
    expect(rows.map(({ job_id }) => job_id)).toEqual(jobs.map(({ id }) => id).sort());
    expect(rows.every(({ payload }) => payload.recordId === event.id)).toBe(true);
  });

  it('discovers a workspace whose only due ingress is a record-event feed', async () => {
    const owner = await plan(people.otherWorkspaceId);
    const source = { ...caller, workspaceId: owner.workspaceId };
    const person = await createRecord(sql, source, 'person', { name: 'Feed listener' });
    await trigger(
      owner,
      {
        kind: 'record_event',
        objectTypeId: await objectId('conversation', owner.workspaceId),
      },
      null,
    );
    const job = await fixtureJob(owner, person.id);
    await logEventFor(sql, source, {
      type: 'conversation',
      channel: 'zoom',
      occurredAt: new Date().toISOString(),
      title: 'A feed-only observation',
      fields: {},
      participants: [{ recordId: person.id }],
      about: [],
    });
    const discovery = db.connect({ role: EXECUTOR_ROLE });
    const due = await discovery<{ workspace_id: string }[]>`
      select * from retainer_jobs_due(null,100)`;
    expect(due.map(({ workspace_id }) => workspace_id)).toContain(owner.workspaceId);
    await new JobSources(sql).process(owner.workspaceId);
    const rows = await db.owner`select kind from job_inbox where job_id=${job.id}`;
    expect(rows).toEqual([{ kind: 'event' }]);
  });

  it('carries the run cause into record changes and suppresses its own plan', async () => {
    const owner = await plan();
    const sibling = await plan();
    const type = await objectId('task');
    const [status] = await db.owner<{ key: string }[]>`
      select key from fields where object_type_id=${type} and name='status'`;
    if (!status) throw new Error('task status field missing');
    const source = {
      kind: 'record_change',
      objectTypeId: type,
      operation: 'update',
      fieldKey: status.key,
      enteredValue: 'done',
    };
    await trigger(owner, source, 'occurrence');
    await trigger(sibling, source, 'occurrence');
    const task = await createRecord(sql, { ...caller, actor: system }, 'task', {
      title: 'Write from a job',
      status: 'todo',
    });
    const records = [{ objectTypeId: type, operation: 'records.patch' }];
    owner.authority.records = records;
    owner.authority.scopes.push('write');
    await db.owner`update job_plan_versions set grant_ceiling=jsonb_set(grant_ceiling,'{records}',${db.owner.json(records)})
      where id=${owner.versionId}`;
    const job = await fixtureJob(owner, task.id);
    const firstCause = randomUUID();
    await inWorkspace(sql, owner.workspaceId, (tx) =>
      routeJobDelivery(tx, owner.workspaceId, {
        planId: owner.planId,
        sourceKind: 'record_event',
        sourceScope: 'test',
        sourceId: 'prior-cause',
        kind: 'event',
        payload: { recordId: task.id },
        jobIds: [job.id],
        cause: [firstCause],
        causeDepth: 1,
      }),
    );
    const run = await new JobEngine(sql).claim(owner.workspaceId, job.id);
    if (!run) throw new Error('expected an active job run');
    await withWrite(
      sql,
      { ...caller, actor: run.actor },
      async (tx, context) => {
        const record = await lockRecord(tx, owner.workspaceId, task.id);
        await admitJob(tx, run.lease, {
          kind: 'record_write',
          operation: 'records.patch',
          objectTypeId: type,
        });
        const object = objectOf(context.schema, record);
        const written = await writeFields(
          tx,
          context,
          object,
          record,
          prepareValues(object, { status: 'done' }, 'update'),
        );
        expect(written.status).toBe('applied');
      },
      { jobLease: run.lease },
    );
    const rows = await db.owner`select plan_id,cause,cause_depth from job_trigger_occurrences
      where focus_record_id=${task.id} and plan_id in (${owner.planId},${sibling.planId})`;
    expect(rows).toEqual([
      { plan_id: sibling.planId, cause: [firstCause, owner.planId], cause_depth: 2 },
    ]);
  });

  it('stops a merge collision, moves an occurrence job, and fences its active attempt on delete', async () => {
    const owner = await plan();
    const survivor = await createRecord(sql, caller, 'person', { name: 'Dana' });
    const incoming = await createRecord(sql, caller, 'person', { name: 'Dana K' });
    const kept = await fixtureJob(owner, survivor.id);
    const collision = await fixtureJob(owner, incoming.id);
    const moved = await fixtureJob(owner, incoming.id, 'occurrence');
    await inWorkspace(sql, owner.workspaceId, (tx) =>
      routeJobDelivery(tx, owner.workspaceId, {
        planId: owner.planId,
        sourceKind: 'record_event',
        sourceScope: 'test',
        sourceId: 'before-merge',
        kind: 'event',
        payload: { recordId: incoming.id },
        jobIds: [moved.id],
      }),
    );
    const engine = new JobEngine(sql);
    const run = await engine.claim(owner.workspaceId, moved.id);
    if (!run) throw new Error('expected active attempt');
    await mergeRecord(sql, caller, survivor.id, { recordId: incoming.id });
    const [lost] = await db.owner`select state,state_reason from jobs where id=${collision.id}`;
    expect(lost).toEqual({ state: 'stopped', state_reason: 'focus_merged_into_active_job' });
    const [resumed] =
      await db.owner`select state,focus_at_claim,fence::text from job_runs where id=${run.lease.runId}`;
    expect(resumed).toMatchObject({ state: 'retry_due', focus_at_claim: survivor.id });
    expect(resumed?.fence).not.toBe(run.lease.fence);
    await deleteRecord(sql, caller, survivor.id);
    const stopped =
      await db.owner`select state,state_reason from jobs where id in (${kept.id},${moved.id})`;
    expect(stopped).toEqual(
      Array.from({ length: 2 }, () => ({ state: 'stopped', state_reason: 'focus_deleted' })),
    );
    const [closed] = await db.owner`select state from job_runs where id=${run.lease.runId}`;
    expect(closed?.state).toBe('fenced');
  });

  it('routes an owned Gmail reply from an unmatched sender, suppresses self imports and lets a reply after the job ended fall through', async () => {
    const gmail = await setupGmailEvidence(db);
    const mailbox = await gmail.mailbox(randomUUID());
    const person = await gmail.person('dana@example.com');
    const owner = await plan(gmail.ws);
    const listener = await plan(gmail.ws);
    const owned = await fixtureJob(owner, person);
    const uncoupled = await fixtureJob(listener, person);
    const questionId = randomUUID();
    await db.owner`update jobs set state='needs_you' where id=${owned.id}`;
    await db.owner`insert into job_questions(id,workspace_id,job_id,record_id,recipient_user_id,question)
      values(${questionId},${gmail.ws},${owned.id},${person},${people.dana.id},'Ready to send?')`;
    const conversation = await objectId('conversation', gmail.ws);
    await trigger(listener, { kind: 'record_event', objectTypeId: conversation }, null);
    const [firstRun] = await db.owner<{ id: string }[]>`
      insert into job_runs (workspace_id,job_id,number,state,retry_until,available_at,claimed_at,notes_at_claim)
        values(${gmail.ws},${owned.id},1,'settled',now(),now(),now(),'{}') returning id`;
    if (!firstRun) throw new Error('fixture run insert failed');
    const [firstAction] = await db.owner<{ id: string }[]>`
      insert into job_actions (workspace_id,job_id,first_run_id,intent_key,kind,operation,request_hash,
          request,account_binding,effect_class,provider_message_id,created_by)
        values(${gmail.ws},${owned.id},${firstRun.id},'send','tool','gmail.send','hash','{}',
          ${db.owner.json({ connectionId: mailbox.connectionId })},'send','self-ledger',${db.owner.json(system)})
        returning id`;
    if (!firstAction) throw new Error('fixture action insert failed');
    await db.owner`insert into job_threads(workspace_id,provider,connection_id,provider_thread_id,job_id,first_action_id)
      values(${gmail.ws},'gmail',${mailbox.connectionId},'owned',${owned.id},${firstAction.id})`;

    const message = {
      messageId: 'parent',
      threadId: 'owned',
      rfcMessageId: '<parent@example.com>',
      from: ['unmatched-parent@example.com'],
    };
    const saved = await gmail.save(mailbox, message);
    expect(saved.kind).toBe('imported');
    const [question] =
      await db.owner`select answer,closed_at from job_questions where id=${questionId}`;
    expect(question).toEqual({ answer: null, closed_at: null });
    await gmail.save(mailbox, message);
    await gmail.save(mailbox, {
      ...message,
      messageId: 'self-ledger',
      rfcMessageId: '<ledger@example.com>',
    });
    await gmail.save(mailbox, {
      ...message,
      messageId: 'self-label',
      rfcMessageId: '<label@example.com>',
      sent: true,
    });
    await db.owner`update jobs set state='stopped',ended_at=now() where id=${owned.id}`;
    await gmail.save(mailbox, {
      ...message,
      messageId: 'late',
      rfcMessageId: '<late@example.com>',
      from: ['dana@example.com'],
    });
    const anotherMailbox = await gmail.mailbox(randomUUID());
    await gmail.save(anotherMailbox, {
      ...message,
      messageId: 'other-account',
      rfcMessageId: '<other-account@example.com>',
      from: ['dana@example.com'],
    });
    await gmail.save(mailbox, {
      ...message,
      messageId: 'new',
      threadId: 'unowned',
      rfcMessageId: '<new@example.com>',
      from: ['dana@example.com'],
    });
    const inbox = await db.owner<{ job_id: string; kind: string }[]>`
      select job_id,kind from job_inbox where job_id in (${owned.id},${uncoupled.id}) order by kind`;
    // The late reply in the ended job's thread falls through to the event trigger (jobs-upgrade §8.2).
    expect(inbox).toEqual([
      { job_id: uncoupled.id, kind: 'event' },
      { job_id: uncoupled.id, kind: 'event' },
      { job_id: uncoupled.id, kind: 'event' },
      { job_id: owned.id, kind: 'reply' },
    ]);
  });
});
