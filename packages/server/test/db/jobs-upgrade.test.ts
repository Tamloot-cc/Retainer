import { randomBytes, randomUUID } from 'node:crypto';
import type { Actor, JobEffectRequest, JobPlanRules } from '@retainer/shared';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { jobRules } from '../../src/agents/rules.js';
import type { Caller } from '../../src/caller.js';
import { RUNTIME_ROLE, type Sql } from '../../src/db/client.js';
import { inWorkspace, type Tx } from '../../src/db/tx.js';
import {
  claimJobThread,
  reserveJobAction,
  resolveJobAction,
  submitJobAction,
} from '../../src/job-runtime/actions.js';
import { admitJob } from '../../src/job-runtime/authority.js';
import {
  appendJobInbox,
  createJob,
  findJobThreadOwner,
  saveReceipt,
} from '../../src/job-runtime/delivery.js';
import { JobEngine } from '../../src/job-runtime/engine.js';
import { jobReviewDigest } from '../../src/job-runtime/review.js';
import type {
  JobAccountBinding,
  JobAction,
  JobAuthority,
  JobLease,
  JobVersion,
} from '../../src/job-runtime/types.js';
import { JobActionBroker } from '../../src/jobs/action-broker.js';
import { jobAuthoringDefinition } from '../../src/jobs/drafts.js';
import { jobRecordActions } from '../../src/jobs/record-actions.js';
import { Jobs } from '../../src/jobs/service.js';
import { JobSources } from '../../src/jobs/sources.js';
import { storeEventBody } from '../../src/memory/event-bodies.js';
import { logEventFor } from '../../src/memory/service.js';
import { createRecord, patchRecord } from '../../src/records/service.js';
import { runSchemaChange } from '../../src/schema-engine/engine.js';
import { routeJobGmailMessage } from '../../src/sources/job-gmail.js';
import { useTestDatabase } from '../helpers/db.js';
import { type Team, team } from '../helpers/people.js';

/**
 * Jobs upgrade (docs/specs/jobs-upgrade.md §20, PR 1): target job 1 from the
 * sweep's tick to a booked appointment, against Postgres, with a controlled
 * mailbox and calendar behind the real action ledger, and the races the
 * spec names.
 */

const db = useTestDatabase();
const system: Actor = { type: 'system', id: 'jobs-upgrade-test' };
const limits = { maxRuns: 40, maxDays: 45, maxSends: 10, runSeconds: 300 };
let sql: Sql;
let people: Team;
let caller: Caller;
let session: Caller;
let workspaceId: string;
let engine: JobEngine;
let sources: JobSources;
let jobs: Jobs;
let broker: JobActionBroker;
let binding: JobAccountBinding;
const objects: Record<'person' | 'task' | 'conversation', string> = {
  person: '',
  task: '',
  conversation: '',
};
let taskPerson = '';

/** What the controlled mailbox sent and the controlled calendar booked. */
const mailbox: { jobId: string; intent: string; threadId: string; subject: string }[] = [];
const calendar: { jobId: string; at: string }[] = [];

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('fixture value missing');
  return value;
}

/**
 * A mailbox and a calendar that answer at once. Each call goes through the
 * real ledger: the grant, the intent, the send charge and the plan rules.
 */
const controlledTools = {
  async enqueue(tx: Tx, lease: JobLease, request: JobEffectRequest): Promise<JobAction> {
    const operation = { kind: 'tool', operation: request.operation } as const;
    await admitJob(tx, lease, operation);
    const action = await reserveJobAction(tx, lease, {
      rules: jobRules,
      intent: request.intent,
      operation,
      input: request.input,
    });
    if (action.status !== 'pending' || action.dispatch_state !== 'reserved') return action;
    const input = request.input as { threadId?: string; subject?: string; at?: string };
    const threadId = input.threadId ?? `thread-${action.id}`;
    if (request.operation === 'mail_send')
      await claimJobThread(tx, lease, action.id, {
        provider: 'mail',
        accountId: required(binding.connectionId),
        providerThreadId: threadId,
      });
    const submitted = await submitJobAction(tx, lease, action.id);
    const resolved = await resolveJobAction(
      tx,
      lease.workspaceId,
      action.id,
      required(submitted.dispatch_nonce),
      request.operation === 'mail_send'
        ? {
            status: 'done',
            result: { threadId },
            providerThreadId: threadId,
            providerMessageId: `message-${action.id}`,
          }
        : { status: 'done', result: { at: input.at ?? null } },
    );
    if (request.operation === 'mail_send')
      mailbox.push({
        jobId: lease.jobId,
        intent: request.intent.item,
        threadId,
        subject: input.subject ?? '',
      });
    else calendar.push({ jobId: lease.jobId, at: input.at ?? '' });
    return resolved;
  },
  async retry(_tx: Tx, _lease: JobLease, action: JobAction) {
    return action;
  },
};

async function fieldKey(objectTypeId: string, name: string) {
  const [row] = await db.owner<{ key: string }[]>`
    select key from fields where object_type_id=${objectTypeId} and name=${name}`;
  return required(row).key;
}

beforeAll(async () => {
  sql = db.connect({ role: RUNTIME_ROLE });
  people = await team(db);
  workspaceId = people.workspaceId;
  caller = {
    actor: { type: 'user', id: people.admin.id },
    workspaceId,
    scopes: ['read', 'write', 'admin'],
  };
  const token = randomBytes(24).toString('hex');
  await db.owner`insert into sessions(token,user_id,expires_at)
    values(${token},${people.admin.id},now()+interval '1 hour')`;
  session = {
    workspaceId,
    userId: people.admin.id,
    actor: { type: 'user', id: people.admin.id },
    scopes: ['read', 'write', 'admin'],
    person: { id: people.admin.id, name: 'Admin', check: { kind: 'session', token } },
  };
  await inWorkspace(sql, workspaceId, (tx) =>
    runSchemaChange(tx, {
      workspaceId,
      actor: caller.actor,
      scopes: ['schema:write', 'admin'],
      operations: [
        {
          op: 'create_field',
          object: 'person',
          field: { name: 'doNotContact', label: 'Do not contact', type: 'boolean' },
        },
        {
          op: 'create_field',
          object: 'person',
          field: {
            name: 'treatment',
            label: 'Treatment',
            type: 'select',
            settings: {
              options: [
                { value: 'consulted', label: 'Consulted' },
                { value: 'in_treatment', label: 'In treatment' },
                { value: 'not_proceeding', label: 'Not proceeding' },
              ],
            },
          },
        },
      ],
    }),
  );
  for (const name of ['person', 'task', 'conversation'] as const) {
    const [row] = await db.owner<{ id: string }[]>`select id from object_types
      where workspace_id=${workspaceId} and name_singular=${name}`;
    objects[name] = required(row).id;
  }
  taskPerson = await fieldKey(objects.task, 'person');

  const registrationId = randomUUID();
  const installationId = randomUUID();
  const connectionId = randomUUID();
  await db.owner`insert into extension_installations(id,workspace_id,registration_id,version,release_digest,
      state,connection_health,granted_actor,granted_scopes,created_by)
    values(${installationId},${workspaceId},${registrationId},'1.0.0',${'c'.repeat(64)},'active','ok',
      'integration','["read","write"]',${db.owner.json(system)})`;
  await db.owner`insert into extension_connections(id,workspace_id,installation_id,owner,owner_id,state,health,settings)
    values(${connectionId},${workspaceId},${installationId},${db.owner.json(caller.actor)},${people.admin.id},
      'active','ok','{}')`;
  const [connection] = await db.owner<{ generation: number }[]>`
    select generation from extension_connections where id=${connectionId}`;
  binding = {
    provider: 'mail',
    installationId,
    registrationId,
    connectionId,
    ownerId: people.admin.id,
    generation: required(connection).generation,
    releaseDigest: 'c'.repeat(64),
  };
  engine = new JobEngine(sql, 'jobs-upgrade-test-ending-secret', { rules: jobRules });
  sources = new JobSources(sql);
  jobs = new Jobs(sql, { approvalSecret: 'jobs-upgrade-test-approval-secret' });
  broker = new JobActionBroker({
    sql,
    engine,
    tool: controlledTools,
    recordWrite: jobRecordActions(sql),
  });
});

const tool = (operation: string, effectClass: 'send' | 'write') => ({
  operation,
  functionId: randomUUID(),
  effectClass,
  inputDigest: 'input',
  outputDigest: 'output',
  registrationId: binding.registrationId,
  connection: 'member' as const,
  model: false,
});

/** The clinic's plan of §15: grants, limits and rules, approved and consented by the admin. */
async function clinicPlan(
  options: { tools?: boolean; rules?: JobPlanRules; limits?: typeof limits } = {},
) {
  const planId = randomUUID();
  const versionId = randomUUID();
  const withTools = options.tools ?? true;
  const ceiling = {
    records: [
      { operation: 'records.get', objectTypeId: objects.person },
      { operation: 'records.query', objectTypeId: objects.task },
      { operation: 'records.get', objectTypeId: objects.task },
      { operation: 'records.patch', objectTypeId: objects.task },
      { operation: 'records.remember', objectTypeId: objects.person },
      { operation: 'records.get', objectTypeId: objects.conversation },
    ],
    model: false,
    tools: withTools ? [tool('mail_send', 'send'), tool('calendar_book', 'write')] : [],
    triggerMember: { userId: people.admin.id, accounts: withTools ? [binding] : [] },
  };
  const rules: JobPlanRules = options.rules ?? {
    stopWhen: {
      objectTypeId: objects.person,
      filter: {
        or: [
          { [await fieldKey(objects.person, 'doNotContact')]: { eq: true } },
          {
            [await fieldKey(objects.person, 'treatment')]: {
              in: ['in_treatment', 'not_proceeding'],
            },
          },
        ],
      },
    },
    sendGapHours: 72,
  };
  const steps = {
    reminder: { scope: 'job', operation: 'mail_send' },
    confirm: { scope: 'job', operation: 'mail_send' },
    book: { scope: 'job', operation: 'calendar_book' },
    remember: { scope: 'job', operation: 'records.remember' },
  };
  await db.owner.begin(async (tx) => {
    await tx`insert into job_plans(id,workspace_id,kind,created_by) values(
      ${planId},${workspaceId},'shared',${tx.json(system)})`;
    await tx`insert into job_plan_versions(id,workspace_id,plan_id,number,name,goal,completion_criteria,
        source,source_digest,sdk_version,input_schema,intent_steps,grant_ceiling,limits,rules,validation,
        consented_by,consent_digest,consented_at,approved_by,approved_at,created_by)
      values(${versionId},${workspaceId},${planId},1,'Pre-treatment follow-up',
        'Get every consulted patient to book and complete their pre-treatment tasks',
        'No open pre-treatment task','source','digest','2','{"type":"object","properties":{}}',
        ${tx.json(steps)},${tx.json(ceiling)},${tx.json(options.limits ?? limits)},${tx.json(rules)},
        '{"status":"valid","sourceDigest":"digest","sdkVersion":"2"}',
        ${people.admin.id},'consent',now(),${tx.json(system)},now(),${tx.json(system)})`;
    await tx`update job_plans set status='active',active_version_id=${versionId},
        feed_position=coalesce((select position from change_counters where workspace_id=${workspaceId}),0)
      where id=${planId}`;
  });
  const authority: JobAuthority = {
    basis: 'shared_plan',
    trigger: true,
    principalUserId: people.admin.id,
    questionRecipientUserId: people.admin.id,
    scopes: ['read', 'write'],
    records: ceiling.records as JobAuthority['records'],
    model: false,
    tools: ceiling.tools,
    accounts: ceiling.triggerMember.accounts,
  };
  return { planId, versionId, authority, ceiling, rules };
}
type Plan = Awaited<ReturnType<typeof clinicPlan>>;

async function trigger(plan: Plan, source: object, keyMode: 'record' | null, due = false) {
  const id = randomUUID();
  const sourceKind = (source as { kind: string }).kind;
  await db.owner`insert into job_triggers(id,workspace_id,plan_id,mode,source_kind,source_spec,key_mode,
      after_position,next_tick_at,due_at,created_by)
    values(${id},${workspaceId},${plan.planId},${keyMode ? 'start' : 'wake'},${sourceKind},
      ${db.owner.json(source as never)},${keyMode},(select feed_position from job_plans where id=${plan.planId}),
      ${due ? db.owner`now()-interval '1 minute'` : null},${due ? db.owner`now()-interval '1 minute'` : null},
      ${db.owner.json(system)})`;
  return id;
}

/** The sweep of §15: open tasks, one job for each task's patient. */
async function sweepTrigger(plan: Plan, maxStarts = 100) {
  const status = await fieldKey(objects.task, 'status');
  return trigger(
    plan,
    {
      kind: 'schedule',
      cron: '0 9 * * 0-4',
      records: {
        objectTypeId: objects.task,
        filter: { [status]: { in: ['todo', 'in_progress'] } },
        focusField: taskPerson,
        reenter: { afterDays: 30 },
        maxStarts,
      },
    },
    'record',
    true,
  );
}

async function patient(name: string, values: Record<string, unknown> = {}) {
  return (await createRecord(sql, caller, 'person', { name, treatment: 'consulted', ...values }))
    .id;
}

async function openTask(person: string, title: string) {
  return (await createRecord(sql, caller, 'task', { title, status: 'todo', person })).id;
}

async function liveJob(planId: string, focus: string) {
  const [row] = await db.owner<{ id: string }[]>`select id from jobs where plan_id=${planId}
    and focus_record_id=${focus} and state in ('running','waiting','needs_you')`;
  return row?.id;
}

const wait = (reason: string, delayMs = 3 * 24 * 3600_000) => ({
  ending: { kind: 'wait' as const, next: { reason, delayMs } },
  notes: {},
  log: reason,
  changed: true,
});
const finish = (outcome: string) => ({
  ending: { kind: 'finish' as const, outcome },
  notes: {},
  log: outcome,
  changed: false,
});

function send(lease: JobLease, step: 'reminder' | 'confirm', item: string, threadId?: string) {
  return broker.invoke(lease, {
    intent: { scope: 'job', step, item },
    kind: 'tool',
    operation: 'mail_send',
    input: { subject: `${step} ${item}`, ...(threadId ? { threadId } : {}) },
  });
}

/** Wakes a waiting job's timer now and claims its run. */
async function wakeTimer(jobId: string) {
  await db.owner`update jobs set timer_at=clock_timestamp()-interval '1 second' where id=${jobId}`;
  await engine.tick(workspaceId);
  return engine.claim(workspaceId, jobId);
}

/** A message from a patient in a thread, routed as the Gmail import routes it. */
async function reply(focus: string, threadId: string, messageId: string) {
  const event = await logEventFor(sql, caller, {
    type: 'conversation',
    channel: 'gmail',
    externalId: messageId,
    occurredAt: new Date().toISOString(),
    title: 'Re: your pre-treatment visits',
    summary: 'Thursday morning works for the X-ray.',
    fields: {},
    participants: [],
    about: [focus],
  });
  await inWorkspace(sql, workspaceId, async (tx) => {
    await storeEventBody(tx, workspaceId, {
      eventId: event.id,
      threadId: null,
      occurredAt: new Date(),
      body: 'Thursday morning works for the X-ray.',
    });
    await routeJobGmailMessage(tx, workspaceId, {
      connectionId: required(binding.connectionId),
      messageId,
      threadId,
      eventId: event.id,
      objectTypeId: objects.conversation,
      linkedRecordIds: [focus],
      owner: await findJobThreadOwner(tx, workspaceId, {
        provider: 'mail',
        accountId: required(binding.connectionId),
        providerThreadId: threadId,
      }),
    });
  });
  return event.id;
}

/** A job of the plan on a record, with an unprompted start from a trigger. */
async function startedJob(plan: Plan, focus: string, keyMode: 'record' | 'occurrence' = 'record') {
  return inWorkspace(sql, workspaceId, async (tx) => {
    const job = await createJob(tx, workspaceId, {
      planId: plan.planId,
      planKind: 'shared',
      versionId: plan.versionId,
      keyMode,
      focusRecordId: focus,
      input: {},
      limits,
      authority: plan.authority,
      startedBy: system,
    });
    const receipt = await saveReceipt(
      tx,
      workspaceId,
      { planId: plan.planId, sourceKind: 'test', sourceScope: 'test', sourceId: randomUUID() },
      'hash',
      'started',
      job.id,
    );
    await appendJobInbox(tx, workspaceId, job, receipt, 'start', {
      triggerId: randomUUID(),
      focusRecordId: focus,
    });
    return job.id;
  });
}

describe('target job 1: the pre-treatment follow-up (jobs-upgrade §15, §20)', () => {
  it('runs from the sweep tick to a booked appointment', async () => {
    const plan = await clinicPlan();
    const sweep = await sweepTrigger(plan);
    const status = await fieldKey(objects.person, 'treatment');
    await trigger(
      plan,
      {
        kind: 'record_event',
        objectTypeId: objects.conversation,
        focus: { objectTypeId: objects.person, filter: { [status]: { eq: 'consulted' } } },
      },
      'record',
    );
    const dana = await patient('Dana');
    const noa = await patient('Noa');
    const eli = await patient('Eli', { doNotContact: true });
    const xray = await openTask(dana, 'X-ray');
    const hygienist = await openTask(dana, 'Hygienist');
    const noaTask = await openTask(noa, 'Dentist');
    await openTask(eli, 'Gum specialist');

    // Sunday 09:00: the tick opens a sweep; its page starts one job per patient.
    expect(await sources.process(workspaceId)).toBeGreaterThan(0);
    await sources.process(workspaceId);
    const [counts] =
      await db.owner`select matched,started,skipped_live,skipped_stop,skipped_reentry,
      capped,finished_at is not null as finished from job_sweeps where trigger_id=${sweep}`;
    expect(counts).toEqual({
      matched: 4,
      started: 2,
      skipped_live: 0,
      skipped_stop: 1,
      skipped_reentry: 0,
      capped: 0,
      finished: true,
    });
    const danaJob = required(await liveJob(plan.planId, dana));
    const noaJob = required(await liveJob(plan.planId, noa));
    expect(await liveJob(plan.planId, eli)).toBeUndefined();

    // Dana's first run reads her context, names both tasks and sends one reminder.
    const first = required(await engine.claim(workspaceId, danaJob));
    const context = await broker.context(first.lease);
    expect(context.job).toMatchObject({
      focusRecordId: dana,
      previous: { jobs: [], sends: [] },
      sendAllowedAt: null,
    });
    const pack = (await broker.read(first.lease, {
      operation: 'records.context',
      args: { object: 'person', id: dana },
    })) as { record: { id: string } };
    expect(pack.record.id).toBe(dana);
    const open = (await broker.read(first.lease, {
      operation: 'records.query',
      args: { object: 'task', filter: { person: dana, status: { neq: 'done' } } },
    })) as { records: { id: string }[] };
    expect(open.records.map(({ id }) => id).sort()).toEqual([xray, hygienist].sort());
    const firstSend = await send(first.lease, 'reminder', '1');
    expect(firstSend.status).toBe('done');
    const threadId = String((firstSend.result as { threadId?: string } | undefined)?.threadId);
    await engine.settle(first.lease, wait('no answer to the first reminder'));

    // Noa's run sends her reminder too.
    const noaRun = required(await engine.claim(workspaceId, noaJob));
    expect((await send(noaRun.lease, 'reminder', '1')).status).toBe('done');
    await engine.settle(noaRun.lease, wait('no answer to the first reminder'));

    // Monday 09:00: the next tick skips Dana and Noa, who have live jobs.
    const nextTick = await sweepTrigger(plan);
    await sources.process(workspaceId);
    await sources.process(workspaceId);
    const [skipped] = await db.owner`select started,skipped_live,skipped_stop from job_sweeps
      where trigger_id=${nextTick}`;
    expect(skipped).toEqual({ started: 0, skipped_live: 2, skipped_stop: 1 });

    // Tuesday: Dana replies in the thread. Her job is claimed ahead of the queue.
    const replyId = await reply(dana, threadId, 'dana-reply');
    const [urgent] =
      await db.owner`select urgent_at is not null as urgent from jobs where id=${danaJob}`;
    expect(urgent).toEqual({ urgent: true });
    const replied = required(await engine.claim(workspaceId));
    expect(replied.lease.jobId).toBe(danaJob);
    expect(replied.deliveries.map(({ kind }) => kind)).toEqual(['reply']);
    expect(
      await broker.read(replied.lease, {
        operation: 'events.content',
        args: { object: 'conversation', id: replyId },
      }),
    ).toBe('Thursday morning works for the X-ray.');
    // The agent books the X-ray, confirms in the thread inside the gap (a prompted run) and remembers.
    const booked = await broker.invoke(replied.lease, {
      intent: { scope: 'job', step: 'book', item: 'xray' },
      kind: 'tool',
      operation: 'calendar_book',
      input: { at: '2026-12-17T09:00:00Z' },
    });
    expect(booked.status).toBe('done');
    expect((await send(replied.lease, 'confirm', 'xray', threadId)).status).toBe('done');
    const remembered = await broker.invoke(replied.lease, {
      intent: { scope: 'job', step: 'remember', item: 'mornings' },
      kind: 'record_write',
      operation: 'records.remember',
      input: { object: 'person', id: dana, text: 'Prefers mornings', source: replyId },
    });
    expect(remembered).toMatchObject({ status: 'done', result: { factId: expect.any(String) } });
    await engine.settle(replied.lease, wait('X-ray on Thursday; hygienist still open', 3600_000));

    // An early wake tempts a second reminder: the gap refuses it, and the run waits.
    const early = required(await wakeTimer(danaJob));
    const earlyContext = await broker.context(early.lease);
    expect(earlyContext.job.sendAllowedAt).not.toBeNull();
    expect(earlyContext.job.previous?.sends.map(({ operation }) => operation)).toEqual([
      'mail_send',
      'mail_send',
    ]);
    expect(await send(early.lease, 'reminder', '2')).toMatchObject({
      status: 'failed',
      errorCode: 'send_gap',
    });
    await engine.settle(early.lease, wait('too soon for another reminder'));

    // Thursday: the X-ray is done. After 72 hours the second reminder names the hygienist only.
    await patchRecord(sql, caller, xray, { values: { status: 'done' } });
    await db.owner`update job_actions set created_at=created_at-interval '4 days'
      where job_id=${danaJob} and status='done'`;
    const sunday = required(await wakeTimer(danaJob));
    expect((await send(sunday.lease, 'reminder', '2')).status).toBe('done');
    await engine.settle(sunday.lease, wait('hygienist still open'));

    // Noa starts treatment: her job stops at its next wake, without running.
    await patchRecord(sql, caller, noa, { values: { treatment: 'in_treatment' } });
    expect(await wakeTimer(noaJob)).toBeNull();
    const [noaEnded] = await db.owner`select state,state_reason from jobs where id=${noaJob}`;
    expect(noaEnded).toEqual({ state: 'stopped', state_reason: 'stop_rule' });
    await patchRecord(sql, caller, noaTask, { values: { status: 'done' } });

    // Monday: the hygienist is booked by phone. The next look finds nothing open and finishes.
    await patchRecord(sql, caller, hygienist, { values: { status: 'done' } });
    const last = required(await wakeTimer(danaJob));
    const none = (await broker.read(last.lease, {
      operation: 'records.query',
      args: { object: 'task', filter: { person: dana, status: { neq: 'done' } } },
    })) as { records: unknown[] };
    expect(none.records).toEqual([]);
    await engine.settle(last.lease, finish('All pre-treatment tasks are done'));
    const [ended] = await db.owner`select state,outcome from jobs where id=${danaJob}`;
    expect(ended).toEqual({ state: 'done', outcome: 'All pre-treatment tasks are done' });

    // Two weeks later she writes in the same thread: the ended job's thread falls
    // through to the event trigger, and a new job starts for her with the email.
    const late = await reply(dana, threadId, 'dana-late');
    await sources.process(workspaceId);
    const rebooked = required(await liveJob(plan.planId, dana));
    expect(rebooked).not.toBe(danaJob);
    const restart = required(await engine.claim(workspaceId, rebooked));
    expect(
      restart.deliveries.map(({ kind, payload }) => ({ kind, eventId: payload.eventId })),
    ).toEqual([{ kind: 'start', eventId: late }]);
    expect(
      await broker.read(restart.lease, {
        operation: 'events.content',
        args: { object: 'conversation', id: late },
      }),
    ).toBe('Thursday morning works for the X-ray.');
    const restartContext = await broker.context(restart.lease);
    expect(restartContext.job.previous?.jobs).toEqual([
      expect.objectContaining({ id: danaJob, state: 'done' }),
    ]);
    expect(
      (
        await broker.invoke(restart.lease, {
          intent: { scope: 'job', step: 'book', item: 'cleaning' },
          kind: 'tool',
          operation: 'calendar_book',
          input: { at: '2027-01-05T09:00:00Z' },
        })
      ).status,
    ).toBe('done');
    await engine.settle(restart.lease, finish('Booked a cleaning'));

    expect(mailbox.filter(({ jobId }) => jobId === danaJob).map(({ intent }) => intent)).toEqual([
      '1',
      'xray',
      '2',
    ]);
    expect(calendar.map(({ at }) => at)).toEqual(
      expect.arrayContaining(['2026-12-17T09:00:00Z', '2027-01-05T09:00:00Z']),
    );

    // Later sweeps: no open task of Dana's matches, so nothing starts.
    const later = await sweepTrigger(plan);
    await sources.process(workspaceId);
    await sources.process(workspaceId);
    const [quiet] =
      await db.owner`select matched,started from job_sweeps where trigger_id=${later}`;
    expect(quiet).toEqual({ matched: 1, started: 0 });
  });
});

describe('jobs upgrade races (§20)', () => {
  it('never sends once a stop-rule change commits, and stops the job at settlement', async () => {
    const plan = await clinicPlan();
    const focus = await patient('Racer');
    const jobId = await startedJob(plan, focus);
    const claimed = required(await engine.claim(workspaceId, jobId));
    const [sent] = await Promise.all([
      send(claimed.lease, 'reminder', '1'),
      patchRecord(sql, caller, focus, { values: { doNotContact: true } }),
    ]);
    expect(['done', 'failed']).toContain(sent.status);
    if (sent.status === 'failed') expect(sent.errorCode).toBe('stop_rule');
    expect(await send(claimed.lease, 'reminder', '2')).toMatchObject({
      status: 'failed',
      errorCode: 'stop_rule',
    });
    await expect(engine.settle(claimed.lease, wait('next reminder'))).resolves.toMatchObject({
      state: 'stopped',
    });
    const [job] = await db.owner`select state_reason from jobs where id=${jobId}`;
    expect(job).toEqual({ state_reason: 'stop_rule' });
  });

  it('lets one of two jobs on a record send inside the gap', async () => {
    const plan = await clinicPlan();
    const focus = await patient('Gap');
    const first = required(await engine.claim(workspaceId, await startedJob(plan, focus)));
    const second = required(
      await engine.claim(workspaceId, await startedJob(plan, focus, 'occurrence')),
    );
    const results = await Promise.all([
      send(first.lease, 'reminder', '1'),
      send(second.lease, 'reminder', '1'),
    ]);
    expect(results.map(({ status }) => status).sort()).toEqual(['done', 'failed']);
    expect(results.find(({ status }) => status === 'failed')?.errorCode).toBe('send_gap');
  });

  it('drops removed outside contacts at the next claim and refuses unapproved additions for a member', async () => {
    const plan = await clinicPlan({ tools: false, rules: {} });
    const outsideContacts = [{ name: 'Example Imaging', email: 'scans@example.com' }];
    const fence = { family: [], outsideContacts };
    const authority: JobAuthority = {
      ...plan.authority,
      trigger: false,
      basis: 'member',
      principalUserId: people.dana.id,
      fence,
    };
    await db.owner`update job_plan_versions set grant_ceiling=grant_ceiling||${db.owner.json({ fence })} where id=${plan.versionId}`;
    const jobId = await startedJob({ ...plan, authority }, await patient('Example'));
    const run = required(await engine.claim(workspaceId, jobId));
    async function change(prior: string, number: number, contacts: typeof outsideContacts) {
      const id = randomUUID();
      await db.owner`insert into job_plan_versions(id,workspace_id,plan_id,number,name,goal,completion_criteria,
        source,source_digest,sdk_version,input_schema,intent_steps,grant_ceiling,limits,rules,validation,created_by)
        select ${id},workspace_id,plan_id,${number},name,goal,completion_criteria,source,source_digest,sdk_version,
        input_schema,intent_steps,grant_ceiling||${db.owner.json({ fence: { family: [], outsideContacts: contacts } })},limits,rules,validation,created_by
        from job_plan_versions where id=${prior}`;
      const [next] = await db.owner<JobVersion[]>`select * from job_plan_versions where id=${id}`;
      await db.owner`update job_plan_versions set consented_by=${people.admin.id},consented_at=now(),
        consent_digest=${jobReviewDigest(required(next))} where id=${id}`;
      await jobs.approveVersion(session, plan.planId, id, prior);
      return id;
    }
    const narrowed = await change(plan.versionId, 2, []);
    const current = async () =>
      (
        await db.owner`select state,state_reason as reason,authority->'fence'->'outsideContacts' as contacts from jobs where id=${jobId}`
      )[0];
    expect(await current()).toMatchObject({ contacts: outsideContacts });
    await engine.settle(run.lease, wait('check'));
    const after = required(await wakeTimer(jobId));
    expect(await current()).toMatchObject({ contacts: [] });
    await engine.settle(after.lease, wait('check'));
    await change(narrowed, 3, outsideContacts);
    expect(await wakeTimer(jobId)).toBeNull();
    expect(await current()).toMatchObject({
      contacts: [],
      state: 'waiting',
      reason: 'job_version_refused',
    });
  });

  it('runs a claim racing an approval on one version, and the next run on the new one', async () => {
    const plan = await clinicPlan({ tools: false });
    const focus = await patient('Moved');
    const jobId = await startedJob(plan, focus);
    const nextId = randomUUID();
    await db.owner`insert into job_plan_versions(id,workspace_id,plan_id,number,name,goal,completion_criteria,
        source,source_digest,sdk_version,input_schema,intent_steps,grant_ceiling,limits,rules,validation,created_by)
      select ${nextId},workspace_id,plan_id,2,name,goal,completion_criteria,'fixed','fixed-digest',sdk_version,
        input_schema,intent_steps,grant_ceiling,limits,rules,
        jsonb_build_object('status','valid','sourceDigest','fixed-digest','sdkVersion',sdk_version),created_by
      from job_plan_versions where id=${plan.versionId}`;
    const [next] = await db.owner<JobVersion[]>`select * from job_plan_versions where id=${nextId}`;
    await db.owner`update job_plan_versions set consented_by=${people.admin.id},consented_at=now(),
      consent_digest=${jobReviewDigest(required(next))} where id=${nextId}`;
    const [claim] = await Promise.all([
      engine.claim(workspaceId, jobId),
      jobs.approveVersion(session, plan.planId, nextId, plan.versionId),
    ]);
    // A claim that read the plan before the approval committed leaves the job for the next claim.
    const run = claim ?? required(await engine.claim(workspaceId, jobId));
    const [pinned] = await db.owner<{ job_version: string; run_version: string }[]>`
      select j.version_id as job_version,r.version_id as run_version from jobs j
      join job_runs r on r.job_id=j.id where r.id=${run.lease.runId}`;
    expect([plan.versionId, nextId]).toContain(required(pinned).run_version);
    expect(required(pinned).job_version).toBe(required(pinned).run_version);
    await engine.settle(run.lease, wait('next look'));
    const after = required(await wakeTimer(jobId));
    const [moved] = await db.owner`select version_id from job_runs where id=${after.lease.runId}`;
    expect(moved).toEqual({ version_id: nextId });
  });

  it('starts one job when a sweep races a person’s Start on the same record', async () => {
    const plan = await clinicPlan({ tools: false, rules: {} });
    const focus = await patient('Both');
    await openTask(focus, 'X-ray');
    await sweepTrigger(plan);
    await sources.process(workspaceId);
    const input = { expectedVersionId: plan.versionId, focusRecordId: focus, input: {} };
    const { approvalProof } = await jobs.prepareStart(session, plan.planId, input);
    const [started] = await Promise.allSettled([
      jobs.start(session, plan.planId, { ...input, approvalProof }, 'race-start'),
      sources.process(workspaceId),
    ]);
    const [live] = await db.owner<{ n: number }[]>`select count(*)::integer as n from jobs
      where plan_id=${plan.planId} and focus_record_id=${focus}
        and state in ('running','waiting','needs_you')`;
    expect(live).toEqual({ n: 1 });
    if (started.status === 'rejected')
      expect(started.reason).toMatchObject({ code: 'job_already_live' });
  });
});

describe('jobs upgrade: sweeps, rules and plan controls', () => {
  it('caps a sweep, keeps re-entry out and lists due work for the executor', async () => {
    const plan = await clinicPlan({ tools: false, rules: {} });
    const sweep = await sweepTrigger(plan, 1);
    const first = await patient('Cap one');
    const second = await patient('Cap two');
    await openTask(first, 'X-ray');
    await openTask(second, 'X-ray');
    await sources.process(workspaceId);
    const [due] = await db.owner<{ workspace_id: string }[]>`
      select workspace_id from retainer_jobs_due(null,500) where workspace_id=${workspaceId}`;
    expect(due).toEqual({ workspace_id: workspaceId });
    await sources.process(workspaceId);
    // The workspace has open tasks from other tests too; only one start fits under the cap.
    const [counts] = await db.owner<{ started: number; capped: number }[]>`
      select started,capped from job_sweeps where trigger_id=${sweep}`;
    expect(required(counts).started).toBe(1);
    expect(required(counts).capped).toBeGreaterThanOrEqual(1);

    // A record whose job ended within 30 days does not enter again.
    const [started] = await db.owner<{ id: string; focus_record_id: string }[]>`
      select id,focus_record_id from jobs where plan_id=${plan.planId}`;
    const ended = required(started);
    await db.owner`update jobs set state='done',ended_at=now() where id=${ended.id}`;
    const again = await sweepTrigger(plan, 1000);
    await sources.process(workspaceId);
    await sources.process(workspaceId);
    const [reentry] = await db.owner<{ skipped_reentry: number }[]>`
      select skipped_reentry from job_sweeps where trigger_id=${again}`;
    expect(required(reentry).skipped_reentry).toBe(1);
    expect(await liveJob(plan.planId, ended.focus_record_id)).toBeUndefined();
    expect(
      await liveJob(plan.planId, ended.focus_record_id === first ? second : first),
    ).toBeDefined();

    const sweeps = await jobs.planSweeps(session, plan.planId);
    expect(sweeps.items.map(({ triggerId }) => triggerId)).toEqual(
      expect.arrayContaining([sweep, again]),
    );
  });

  it('blocks a sweep whose filter no longer fits and refuses a broken filter when saved', async () => {
    const plan = await clinicPlan({ tools: false, rules: {} });
    const broken = await trigger(
      plan,
      {
        kind: 'schedule',
        cron: '0 9 * * *',
        records: { objectTypeId: objects.task, filter: { missing: { eq: 1 } }, reenter: 'always' },
      },
      'record',
      true,
    );
    await sources.process(workspaceId);
    await sources.process(workspaceId);
    const [blocked] =
      await db.owner`select status,blocked_code from job_triggers where id=${broken}`;
    expect(blocked).toEqual({ status: 'blocked', blocked_code: 'invalid_filter' });
    await expect(
      jobs.previewTrigger(session, plan.planId, {
        kind: 'record_change',
        objectTypeId: objects.task,
        operation: 'update',
        filter: { missing: { eq: 1 } },
      }),
    ).rejects.toMatchObject({ code: 'invalid_filter' });
  });

  it('starts a record-change job only for a record that is in the filter now', async () => {
    const plan = await clinicPlan({ tools: false, rules: {} });
    const status = await fieldKey(objects.task, 'status');
    await trigger(
      plan,
      {
        kind: 'record_change',
        objectTypeId: objects.task,
        operation: 'update',
        filter: { [status]: { eq: 'in_progress' } },
      },
      'record',
    );
    const focus = await patient('Changer');
    const outside = await openTask(focus, 'Outside');
    const inside = await openTask(focus, 'Inside');
    await patchRecord(sql, caller, outside, { values: { title: 'Still outside' } });
    await patchRecord(sql, caller, inside, { values: { status: 'in_progress' } });
    await sources.process(workspaceId);
    await sources.process(workspaceId);
    const started = await db.owner<{ focus_record_id: string }[]>`
      select focus_record_id from jobs where plan_id=${plan.planId}`;
    expect(started).toEqual([{ focus_record_id: inside }]);
  });

  it('previews what a trigger would start and reports a plan’s stats', async () => {
    const plan = await clinicPlan();
    const status = await fieldKey(objects.task, 'status');
    const focus = await patient('Previewed');
    const stopped = await patient('Previewed stop', { doNotContact: true });
    await openTask(focus, 'X-ray');
    await openTask(stopped, 'X-ray');
    const preview = await jobs.previewTrigger(session, plan.planId, {
      kind: 'schedule',
      cron: '0 9 * * *',
      records: {
        objectTypeId: objects.task,
        filter: { [status]: { eq: 'todo' }, title: { eq: 'X-ray' } },
        focusField: taskPerson,
        reenter: 'always',
      },
    });
    expect(preview.wouldStart).toBeLessThan(preview.matched);
    expect(preview.sample.length).toBeGreaterThan(0);
    const jobId = await startedJob(plan, focus);
    // No send yet: nothing to name as the last one.
    expect((await jobs.planStats(session, plan.planId)).lastSendAt).toBeNull();
    const claimed = required(await engine.claim(workspaceId, jobId));
    expect((await send(claimed.lease, 'reminder', '1')).status).toBe('done');
    const timeline = (await broker.read(claimed.lease, {
      operation: 'records.timeline',
      args: { object: 'person', id: focus, limit: 5 },
    })) as { items: unknown[] };
    expect(Array.isArray(timeline.items)).toBe(true);
    await engine.settle(claimed.lease, wait('next reminder'));
    const stats = await jobs.planStats(session, plan.planId);
    expect(stats).toEqual({
      live: { running: 0, waiting: 1, needs_you: 0 },
      failing: 0,
      ended: [],
      sendsLast30Days: 1,
      lastSendAt: expect.any(String),
    });
    const [sent] = await db.owner<{ at: Date }[]>`select max(created_at) as at from job_actions
      where workspace_id=${workspaceId} and job_id=${jobId}`;
    expect(new Date(stats.lastSendAt ?? 0).getTime()).toBe(sent?.at.getTime());
    // A send older than 30 days is still the last one, but no longer counted.
    await db.owner`update job_actions set created_at=now()-interval '31 days'
      where workspace_id=${workspaceId} and job_id=${jobId}`;
    const older = await jobs.planStats(session, plan.planId);
    expect(older.sendsLast30Days).toBe(0);
    expect(older.lastSendAt).not.toBeNull();
  });

  it('pauses a plan after five jobs fail in a row, and resumes it with the count cleared', async () => {
    const plan = await clinicPlan({ tools: false, rules: {} });
    for (let index = 0; index < 5; index++) {
      const jobId = await startedJob(plan, await patient(`Failing ${index}`));
      // Each attempt is retried before the run counts as failed.
      for (;;) {
        const claimed = required(await engine.claim(workspaceId, jobId));
        if (!(await engine.fail(claimed.lease, 'runner_crashed')).retrying) break;
      }
    }
    const [paused] = await db.owner`select status,paused_reason,failed_streak from job_plans
      where id=${plan.planId}`;
    expect(paused).toEqual({ status: 'paused', paused_reason: 'failures', failed_streak: 5 });
    await jobs.pause(session, plan.planId, plan.versionId, false);
    const [resumed] = await db.owner`select status,paused_reason,failed_streak from job_plans
      where id=${plan.planId}`;
    expect(resumed).toEqual({ status: 'active', paused_reason: null, failed_streak: 0 });
  });

  it('retries every job of a plan with an error and stops every live one', async () => {
    const plan = await clinicPlan({ tools: false, rules: {} });
    const failing = await startedJob(plan, await patient('Failing'));
    const waiting = await startedJob(plan, await patient('Waiting'));
    await db.owner`update jobs set state='waiting',state_reason='runner_crashed',failing_since=now(),
      next_run_at=null where id=${failing}`;
    expect((await jobs.planStats(session, plan.planId)).failing).toBe(1);
    const retried = await jobs.controlPlanJobs(session, plan.planId, plan.versionId, 'retry');
    expect(retried).toEqual({ planId: plan.planId, affectedJobs: 1 });
    const stopped = await jobs.controlPlanJobs(session, plan.planId, plan.versionId, 'stop');
    expect(stopped).toEqual({ planId: plan.planId, affectedJobs: 2 });
    const states = await db.owner<{ state: string }[]>`select state from jobs
      where id in (${failing},${waiting}) order by id`;
    expect(states).toEqual([{ state: 'stopped' }, { state: 'stopped' }]);
  });

  it('refuses a person’s Start on a record the stop rule matches', async () => {
    const plan = await clinicPlan({ tools: false });
    const focus = await patient('Opted out', { doNotContact: true });
    const input = { expectedVersionId: plan.versionId, focusRecordId: focus, input: {} };
    const { approvalProof } = await jobs.prepareStart(session, plan.planId, input);
    await expect(
      jobs.start(session, plan.planId, { ...input, approvalProof }, 'opted-out'),
    ).rejects.toMatchObject({ code: 'job_stop_rule' });
  });

  it('counts failed final runs toward the pause', async () => {
    const plan = await clinicPlan({ tools: false, rules: {}, limits: { ...limits, maxRuns: 1 } });
    for (let index = 0; index < 5; index++) {
      const jobId = await startedJob(plan, await patient(`Final ${index}`));
      for (;;) {
        const claimed = required(await engine.claim(workspaceId, jobId));
        if (!(await engine.fail(claimed.lease, 'runner_crashed')).retrying) break;
      }
    }
    const [paused] =
      await db.owner`select status,paused_reason from job_plans where id=${plan.planId}`;
    expect(paused).toEqual({ status: 'paused', paused_reason: 'failures' });
  });

  it('keeps the rules when a plan is read for editing', async () => {
    const plan = await clinicPlan();
    const [version] = await db.owner<JobVersion[]>`select * from job_plan_versions
      where id=${plan.versionId}`;
    expect(jobAuthoringDefinition(required(version)).rules).toEqual(plan.rules);
  });

  it('refuses Run now for a sweep, and starts nothing after its trigger is disabled', async () => {
    const plan = await clinicPlan({ tools: false, rules: {} });
    const sweep = await sweepTrigger(plan);
    await expect(
      jobs.runNow(session, plan.planId, { expectedVersionId: plan.versionId, input: {} }, 'now'),
    ).rejects.toMatchObject({ code: 'job_run_now_sweep' });
    await openTask(await patient('Disabled'), 'X-ray');
    await sources.process(workspaceId);
    await db.owner`update job_triggers set status='disabled' where id=${sweep}`;
    await sources.process(workspaceId);
    const [closed] = await db.owner`select started,finished_at is not null as finished
      from job_sweeps where trigger_id=${sweep}`;
    expect(closed).toEqual({ started: 0, finished: true });
  });

  it('closes an open sweep when an admin discards held work', async () => {
    const plan = await clinicPlan({ tools: false, rules: {} });
    const sweep = await sweepTrigger(plan);
    await openTask(await patient('Held'), 'X-ray');
    await sources.process(workspaceId);
    await jobs.pause(session, plan.planId, plan.versionId, true);
    await jobs.held(session, plan.planId, { expectedVersionId: plan.versionId, action: 'discard' });
    await jobs.pause(session, plan.planId, plan.versionId, false);
    await sources.process(workspaceId);
    const [closed] = await db.owner`select started,finished_at is not null as finished
      from job_sweeps where trigger_id=${sweep}`;
    expect(closed).toEqual({ started: 0, finished: true });
  });

  it('starts a record-change job when a second trigger of the plan takes the record', async () => {
    const plan = await clinicPlan({ tools: false, rules: {} });
    const status = await fieldKey(objects.task, 'status');
    const change = (value: string) => ({
      kind: 'record_change',
      objectTypeId: objects.task,
      operation: 'update',
      filter: { [status]: { eq: value } },
    });
    await trigger(plan, change('done'), 'record');
    await trigger(plan, change('in_progress'), 'record');
    const task = await openTask(await patient('Second'), 'X-ray');
    await patchRecord(sql, caller, task, { values: { status: 'in_progress' } });
    await sources.process(workspaceId);
    await sources.process(workspaceId);
    expect(await liveJob(plan.planId, task)).toBeDefined();
  });

  it('does not let a record-change trigger added after the change take it', async () => {
    const plan = await clinicPlan({ tools: false, rules: {} });
    const status = await fieldKey(objects.task, 'status');
    await trigger(
      plan,
      {
        kind: 'record_change',
        objectTypeId: objects.task,
        operation: 'update',
        filter: { [status]: { eq: 'done' } },
      },
      'record',
    );
    const task = await openTask(await patient('Late trigger'), 'X-ray');
    await patchRecord(sql, caller, task, { values: { status: 'in_progress' } });
    // Added after the change was captured: it never saw that change.
    await trigger(
      plan,
      { kind: 'record_change', objectTypeId: objects.task, operation: 'update' },
      'record',
    );
    await sources.process(workspaceId);
    await sources.process(workspaceId);
    expect(await liveJob(plan.planId, task)).toBeUndefined();
  });

  it('refuses an authorized resend once the record opts out', async () => {
    const plan = await clinicPlan();
    const focus = await patient('Resent');
    const jobId = await startedJob(plan, focus);
    const first = required(await engine.claim(workspaceId, jobId));
    const sent = await send(first.lease, 'reminder', '1');
    await engine.settle(first.lease, wait('waiting for an answer'));
    const [action] = await db.owner<
      { request_hash: string }[]
    >`update job_actions set status='unknown'
      where id=${sent.actionId} returning request_hash`;
    const replacement = await jobs.authorizeActionRetry(
      session,
      jobId,
      sent.actionId,
      { expectedRequestHash: required(action).request_hash, acknowledgeUnknown: true },
      'resend',
    );
    const retry = required(await engine.claim(workspaceId, jobId));
    await patchRecord(sql, caller, focus, { values: { doNotContact: true } });
    expect(await broker.dispatchRetry(retry.lease, replacement.id)).toMatchObject({
      status: 'failed',
      errorCode: 'stop_rule',
    });
    const [job] = await db.owner`select send_count from jobs where id=${jobId}`;
    expect(job).toEqual({ send_count: 1 });
  });

  it('starts an event job through a later start trigger when the first one refuses the record', async () => {
    const plan = await clinicPlan({ tools: false, rules: {} });
    const treatment = await fieldKey(objects.person, 'treatment');
    const start = (value: string) => ({
      kind: 'record_event',
      objectTypeId: objects.conversation,
      focus: { objectTypeId: objects.person, filter: { [treatment]: { eq: value } } },
    });
    const ids = [await trigger(plan, start('consulted'), 'record')];
    ids.push(await trigger(plan, start('consulted'), 'record'));
    // The trigger tried first takes only booked patients; the other takes this one.
    // The other was enabled later, after records changed in the workspace.
    const [first, later] = [...ids].sort() as [string, string];
    await db.owner`update job_triggers set source_spec=${db.owner.json(start('booked') as never)}
      where id=${first}`;
    await db.owner`update job_triggers set after_position=coalesce(after_position,0)+50
      where id=${later}`;
    const focus = await patient('Second trigger');
    await reply(focus, `thread-${randomUUID()}`, `message-${randomUUID()}`);
    await sources.process(workspaceId);
    await sources.process(workspaceId);
    expect(await liveJob(plan.planId, focus)).toBeDefined();
  });

  it('claims nothing once a failure that paused the plan commits while the claim waits', async () => {
    const plan = await clinicPlan({ tools: false, rules: {} });
    const jobId = await startedJob(plan, await patient('Paused mid-claim'));
    // Runs other tests left leased fill the default concurrency; this claim must reach the plan row.
    const wide = new JobEngine(sql, 'jobs-upgrade-test-ending-secret', {
      concurrency: 32,
      rules: jobRules,
    });
    let claim: ReturnType<typeof engine.claim> | undefined;
    await db.owner.begin(async (tx) => {
      await tx`select 1 from job_plans where id=${plan.planId} for no key update`;
      await tx`update job_plans set status='paused',paused_reason='failures' where id=${plan.planId}`;
      const [blocker] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
      claim = wide.claim(workspaceId, jobId);
      await vi.waitFor(async () => {
        const [row] = await db.owner<
          { n: number }[]
        >`select count(*)::int as n from pg_stat_activity
          where ${required(blocker).pid}=any(pg_blocking_pids(pid))`;
        expect(row?.n).toBe(1);
      });
    });
    expect(await claim).toBeNull();
    await db.owner`update job_plans set status='active',paused_reason=null where id=${plan.planId}`;
  });
});
