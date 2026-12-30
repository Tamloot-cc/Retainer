import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Actor } from '@retainer/shared';
import { describe, expect, it } from 'vitest';
import type { Caller } from '../../src/caller.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { inWorkspace } from '../../src/db/tx.js';
import { resolveJobAction } from '../../src/job-runtime/actions.js';
import type { DecidedCall } from '../../src/job-runtime/decisions.js';
import {
  appendJobInbox,
  createJob,
  routeJobDelivery,
  saveReceipt,
} from '../../src/job-runtime/delivery.js';
import type { JobAccountBinding, JobAuthority, JobReport } from '../../src/job-runtime/types.js';
import { createRecord } from '../../src/records/service.js';
import { getSchema } from '../../src/schema/compiled.js';
import { runSchemaChange } from '../../src/schema-engine/engine.js';
import { applyTemplate } from '../../src/templates/apply.js';
import type {
  AgentAnswer,
  AgentTurn,
  FollowUpInput,
  WorkerStart,
} from '../helpers/agent-worker.js';
import { useTestDatabase } from '../helpers/db.js';

/**
 * The five crash cases of docs/specs/persistent-agents-evaluation.md §2. A
 * worker is a process of its own, killed with SIGKILL. The scripted model and
 * the providers' receipts live here, outside it.
 */
const db = useTestDatabase();
const DANA = 'dana@example.test';

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('expected a value');
  return value;
}
const finish: JobReport = {
  ending: { kind: 'finish', outcome: 'done' },
  notes: {},
  log: 'finished',
  changed: true,
};
const wait: JobReport = { ...finish, ending: { kind: 'wait' }, log: 'waiting', changed: false };

/** The outside world: what the model was asked and what the providers accepted. */
class World {
  turns: AgentTurn[] = [];
  mailRequests: string[] = [];
  mails = new Map<string, { to: string; body: string }>();
  bookings = new Map<string, string>();
  slot = '10:00';
  script: ((turn: AgentTurn) => AgentAnswer)[] = [];

  answer(kind: string, payload: unknown): unknown {
    if (kind === 'model') {
      this.turns.push(payload as AgentTurn);
      const next = this.script.shift();
      if (!next) throw new Error(`the model was asked once more than scripted`);
      return next(payload as AgentTurn);
    }
    if (kind === 'slot') return this.slot;
    const { key, input } = (payload ?? {}) as { key: string; input: { to: string; body: string } };
    if (kind === 'mail') {
      this.mailRequests.push(key);
      if (!this.mails.has(key)) this.mails.set(key, input);
      return { status: 'done', providerMessageId: `mail-${key}`, result: { sent: true } };
    }
    if (kind === 'findMail')
      return this.mails.has(payload as string)
        ? { status: 'done', providerMessageId: `mail-${payload}`, result: { found: true } }
        : null;
    if (kind === 'book') {
      const id = `appointment-${this.bookings.size + 1}`;
      this.bookings.set(key, id);
      return { status: 'done', result: { id } };
    }
    if (kind === 'findBooking') {
      const id = this.bookings.get(payload as string);
      return id ? { status: 'done', result: { id } } : null;
    }
    return null;
  }
}

async function fixture({ runSeconds = 60, maxSends = 5 } = {}) {
  const { owner } = db;
  const workspaceId = randomUUID();
  const org = randomUUID();
  const userId = randomUUID();
  const planId = randomUUID();
  const versionId = randomUUID();
  const actor: Actor = { type: 'user', id: userId, name: 'admin' };
  await owner`insert into organizations(id,name) values(${org},'Agents')`;
  await owner`insert into workspaces(id,organization_id,slug,name) values(${workspaceId},${org},${workspaceId},'Agents')`;
  await owner`insert into users(id,name,email) values(${userId},'admin',${`${userId}@example.test`})`;
  await owner`insert into organization_members(organization_id,user_id,role) values(${org},${userId},'member')`;
  await owner`insert into workspace_members(organization_id,workspace_id,user_id,role) values(${org},${workspaceId},${userId},'admin')`;
  const sql = db.connect({ role: RUNTIME_ROLE });
  const caller: Caller = {
    workspaceId,
    actor,
    scopes: ['admin', 'read', 'write', 'schema:write'],
  };
  await inWorkspace(sql, workspaceId, (tx) =>
    applyTemplate(tx, { ...caller, name: 'starter', trusted: true }),
  );
  const change = await inWorkspace(sql, workspaceId, (tx) =>
    runSchemaChange(tx, {
      workspaceId,
      actor,
      scopes: caller.scopes,
      operations: [
        {
          op: 'create_object',
          object: {
            nameSingular: 'patient',
            namePlural: 'patients',
            labelSingular: 'Patient',
            labelPlural: 'Patients',
            labelField: 'name',
            fields: [
              { name: 'name', label: 'Name', type: 'text' },
              { name: 'stage', label: 'Stage', type: 'text' },
            ],
          },
        },
        {
          op: 'create_object',
          object: {
            nameSingular: 'appointment',
            namePlural: 'appointments',
            labelSingular: 'Appointment',
            labelPlural: 'Appointments',
            labelField: 'title',
            fields: [{ name: 'title', label: 'Title', type: 'text' }],
          },
        },
      ],
    }),
  );
  expect(change.status, change.change?.error ?? '').toBe('applied');
  const schema = await inWorkspace(sql, workspaceId, (tx) => getSchema(tx, workspaceId));
  const patientType = required(schema.objectsByName.get('patient'));
  const appointmentType = required(schema.objectsByName.get('appointment'));
  const titleKey = required(appointmentType.fieldsByName.get('title')).key;
  const stageKey = required(patientType.fieldsByName.get('stage')).key;
  const patient = (await createRecord(sql, caller, 'patient', { name: 'Dana' })).record.id;

  const binding: JobAccountBinding = {
    provider: 'gmail',
    installationId: randomUUID(),
    registrationId: randomUUID(),
    connectionId: randomUUID(),
    ownerId: userId,
    generation: 1,
  };
  const connectionId = required(binding.connectionId);
  await owner`insert into extension_installations(id,workspace_id,registration_id,version,release_digest,state,connection_health,
    granted_actor,granted_scopes,created_by) values(${binding.installationId},${workspaceId},${binding.registrationId},'1.0.0','test','active','ok',
    'agent','["read","write"]',${owner.json(actor)})`;
  await owner`insert into extension_connections(id,workspace_id,installation_id,owner,owner_id,state,settings)
    values(${connectionId},${workspaceId},${binding.installationId},${owner.json(actor)},${userId},'active','{"gmailCompose":true}')`;
  const tool = (operation: string, effectClass: 'send' | 'write') => ({
    operation,
    effectClass,
    registrationId: binding.registrationId,
    functionId: randomUUID(),
    connection: 'member' as const,
    inputDigest: 'test',
    outputDigest: 'test',
    model: false,
  });
  const grant = {
    records: [
      { operation: 'records.upsert', objectTypeId: appointmentType.id },
      { operation: 'records.patch', objectTypeId: patientType.id },
    ],
    model: true,
    tools: [tool('gmail_send_email', 'send'), tool('clinic_book', 'write')],
    functions: ['bookAndConfirm'],
  };
  const limits = { maxRuns: 10, maxDays: 5, maxSends, runSeconds };
  // An agent's version: instructions, and none of a program's columns.
  await owner`insert into job_plans(id,workspace_id,kind,created_by)
    values(${planId},${workspaceId},'agent',${owner.json(actor)})`;
  await owner`insert into job_plan_versions(id,workspace_id,plan_id,number,name,goal,completion_criteria,
      input_schema,definition,grant_ceiling,limits,approved_at,approved_by,created_by)
    values(${versionId},${workspaceId},${planId},1,'Coordinator','Book Dana','Booked','{}',
      '{"instructions":"Book and confirm."}',${owner.json(grant)},${owner.json(limits)},now(),
      ${owner.json(actor)},${owner.json(actor)})`;
  await owner`update job_plans set status='active',active_version_id=${versionId} where id=${planId}`;
  const authority: JobAuthority = {
    basis: 'member',
    principalUserId: userId,
    questionRecipientUserId: userId,
    trigger: false,
    scopes: ['read', 'write'],
    ...grant,
    accounts: [binding],
  };
  const jobId = await inWorkspace(sql, workspaceId, async (tx) => {
    const job = await createJob(tx, workspaceId, {
      planId,
      planKind: 'agent',
      versionId,
      keyMode: 'occurrence',
      focusRecordId: null,
      input: {},
      authority,
      limits,
      startedBy: actor,
    });
    const key = { planId, sourceKind: 'start', sourceScope: 'test', sourceId: 'start' };
    const accepted = await saveReceipt(tx, workspaceId, key, 'start', 'started', job.id);
    await appendJobInbox(tx, workspaceId, job, accepted, 'start', {});
    return job.id;
  });

  const world = new World();
  const followUp: FollowUpInput = {
    to: DANA,
    patient,
    appointmentType: appointmentType.id,
    patientType: patientType.id,
    stageKey,
    titleKey,
  };
  const send = (body: string): DecidedCall => ({
    operation: { kind: 'tool', operation: 'gmail_send_email' },
    input: { to: DANA, body },
    targets: [`email:${DANA}`],
  });
  const call = (input: Partial<FollowUpInput> = {}): DecidedCall => ({
    operation: { kind: 'function', operation: 'bookAndConfirm' },
    input: { ...followUp, ...input },
  });
  const bookRecord: DecidedCall = {
    operation: {
      kind: 'record_write',
      operation: 'records.upsert',
      objectTypeId: appointmentType.id,
    },
    input: { object: 'appointment', values: { [titleKey]: 'Visit at 10:00' } },
  };
  const bookOutside: DecidedCall = {
    operation: { kind: 'tool', operation: 'clinic_book' },
    input: { at: '10:00' },
    targets: [`booking:${patient}`],
  };

  type Point = { kind: string; payload: unknown };
  /** Starts a worker process. `at` may hold it, or return 'kill' to end it with SIGKILL. */
  function worker(
    at: (point: Point) => 'kill' | undefined | Promise<undefined> = () => undefined,
    mail: WorkerStart['mail'] = 'neither',
  ) {
    const child = fork(fileURLToPath(new URL('../helpers/agent-worker.ts', import.meta.url)), {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      execArgv: ['--import', 'tsx'],
      env: {
        ...process.env,
        TSX_TSCONFIG_PATH: fileURLToPath(
          new URL('../helpers/agent-worker-tsconfig.json', import.meta.url),
        ),
      },
    });
    type Result = { claimed: boolean; settled?: { state: string }; error?: string };
    return new Promise<Result & { signal: string | null }>((resolve, reject) => {
      let result: Result = { claimed: true };
      child.on('error', reject);
      child.on('exit', (_code, signal) => resolve({ ...result, signal }));
      child.on('message', (message: Point & { id?: number }) => {
        void (async () => {
          if (message.kind === 'ready') {
            const start: WorkerStart = { url: db.url, workspaceId, jobId, connectionId, mail };
            child.send({ start });
          } else if (message.kind === 'result') result = message.payload as Result;
          else {
            // Asking the model or a provider takes effect even when its answer is lost.
            const value = world.answer(message.kind, message.payload) ?? null;
            if ((await at(message)) === 'kill') child.kill('SIGKILL');
            else child.send({ id: message.id, value });
          }
        })().catch((error) => {
          child.kill('SIGKILL');
          reject(error);
        });
      });
    });
  }
  /** Runs a worker that must die at the first point that matches. */
  async function killed(at: (point: Point) => boolean, mail?: WorkerStart['mail']) {
    const died = await worker((point) => (at(point) ? 'kill' : undefined), mail);
    expect(died.signal).toBe('SIGKILL');
  }
  return {
    world,
    send,
    call,
    bookRecord,
    bookOutside,
    worker,
    killed,
    jobId,
    patient,
    run: () =>
      owner<{ id: string; attempt: number; state: string; fence: string }[]>`
        select id,attempt,state,fence::text as fence from job_runs where job_id=${jobId} order by number`,
    job: async () =>
      required(
        (
          await owner<{ state: string; state_reason: string | null; send_count: number }[]>`
            select state,state_reason,send_count from jobs where id=${jobId}`
        )[0],
      ),
    /** As if the dead worker's lease had run out. */
    expireLease: () => owner`update job_runs set lease_until=clock_timestamp()-interval '1 second',
      effects_until=clock_timestamp()-interval '1 second' where job_id=${jobId} and state='leased'`,
    /** As if the wait after a failed run had passed. */
    passBackoff: () => owner`update jobs set next_run_at=clock_timestamp(),retry_after=null
      where id=${jobId}`,
    note: (text: string) =>
      inWorkspace(sql, workspaceId, (tx) =>
        routeJobDelivery(tx, workspaceId, {
          planId,
          sourceKind: 'note',
          sourceScope: jobId,
          sourceId: text,
          kind: 'note',
          payload: { author: actor, text },
          jobIds: [jobId],
        }),
      ),
    actions: () =>
      owner<
        {
          id: string;
          operation: string;
          step: string | null;
          status: string;
          error_code: string | null;
          first_run_id: string;
          dispatch_run_id: string | null;
          dispatch_nonce: string | null;
          result: { id?: string } | null;
        }[]
      >`select * from job_actions where job_id=${jobId} order by id`,
    decisions: () => owner`select id from job_decisions where job_id=${jobId}`,
    appointments: () =>
      owner<{ id: string; label: string }[]>`select id,label from records
        where workspace_id=${workspaceId} and object_type_id=${appointmentType.id}`,
    stageWrites: () =>
      owner`select a.id from field_assertions a join fields f on f.id=a.field_id
        where a.record_id=${patient} and f.key=${stageKey}`,
    /** What a provider's late receipt does: settles the original dispatch. */
    receipt: (action: { id: string; dispatch_nonce: string | null }) =>
      inWorkspace(sql, workspaceId, (tx) =>
        resolveJobAction(tx, workspaceId, action.id, required(action.dispatch_nonce), {
          status: 'done',
          providerMessageId: `mail-${action.id}`,
          result: { found: true },
        }),
      ),
  };
}
/** Holds a worker at a point until it is released. */
function gate(kind: string) {
  let arrive!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  const released = new Promise<undefined>((resolve) => {
    release = () => resolve(undefined);
  });
  return {
    reached,
    release,
    at: (point: { kind: string }) => {
      if (point.kind !== kind) return undefined;
      arrive();
      return released;
    },
  };
}
const point = (kind: string) => (at: { kind: string }) => at.kind === kind;

describe.concurrent('case 1: the worker dies after saving the decision, before dispatch', () => {
  it('carries the saved request out once, after the real lease runs out, without the model', async () => {
    const f = await fixture({ runSeconds: 5 });
    f.world.script = [() => ({ calls: [f.send('Hello')], report: finish })];
    await f.killed(point('saved'));
    const [saved] = await f.actions();
    expect(saved).toMatchObject({ status: 'pending', dispatch_nonce: null });
    expect(f.world.mails.size).toBe(0);
    // Nothing takes over while the lease stands.
    expect(await f.worker()).toMatchObject({ claimed: false });
    let replaced = await f.worker();
    for (; !replaced.claimed; replaced = await f.worker())
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(replaced.settled?.state).toBe('done');
    expect(f.world.turns).toHaveLength(1);
    expect(await f.decisions()).toHaveLength(1);
    expect(await f.actions()).toMatchObject([{ id: saved?.id, status: 'done' }]);
    expect(f.world.mailRequests).toEqual([saved?.id]);
    expect(await f.run()).toMatchObject([{ attempt: 2, fence: '2', state: 'settled' }]);
    expect((await f.job()).send_count).toBe(1);
  }, 90_000);

  it('lets one of two replacements act, and refuses the stale worker while it does', async () => {
    const f = await fixture();
    f.world.script = [() => ({ calls: [f.send('Hello')], report: finish })];
    const saved = gate('saved');
    const stale = f.worker(saved.at);
    await saved.reached;
    await f.expireLease();
    const claimed = gate('claimed');
    const both = [f.worker(claimed.at), f.worker(claimed.at)];
    await claimed.reached;
    // The job is live and its run is leased, to someone else: only the fence is in the way.
    expect(await f.run()).toMatchObject([{ state: 'leased', fence: '2' }]);
    saved.release();
    expect(await stale).toMatchObject({ error: 'stale_lease', signal: null });
    expect(f.world.mailRequests).toHaveLength(0);
    claimed.release();
    expect((await Promise.all(both)).filter((worker) => worker.claimed)).toHaveLength(1);
    expect(f.world.mailRequests).toHaveLength(1);
    expect(f.world.turns).toHaveLength(1);
    expect(await f.actions()).toMatchObject([{ status: 'done' }]);
  }, 60_000);
});

describe.concurrent('case 2: the email was accepted and the answer was lost', () => {
  it.each([
    { mail: 'receipt' as const, requests: 1 },
    { mail: 'key' as const, requests: 2 },
  ])(
    'recovers by $mail',
    async ({ mail, requests }) => {
      const f = await fixture();
      f.world.script = [() => ({ calls: [f.send('Hello')], report: finish })];
      await f.killed(point('mail'), mail);
      expect(await f.actions()).toMatchObject([{ status: 'pending' }]);
      await f.expireLease();
      expect((await f.worker(undefined, mail)).settled?.state).toBe('done');
      expect(f.world.turns).toHaveLength(1);
      expect(f.world.mails.size).toBe(1);
      expect(f.world.mailRequests).toHaveLength(requests);
      expect(new Set(f.world.mailRequests).size).toBe(1);
      expect(await f.actions()).toMatchObject([{ status: 'done' }]);
      expect((await f.job()).send_count).toBe(1);
    },
    60_000,
  );

  it.each([
    { mail: 'key' as const, state: 'done', status: 'done', mails: 1 },
    // No receipt does not prove that nothing was sent, so it stays Unknown.
    { mail: 'receipt' as const, state: 'waiting', status: 'unknown', mails: 0 },
  ])(
    'after a dispatch that never reached the provider, with $mail, is $status',
    async (c) => {
      const f = await fixture();
      f.world.script = [
        () => ({ calls: [f.send('Hello')], report: finish }),
        () => ({ calls: [], report: wait }),
      ];
      await f.killed(point('granted'), c.mail);
      await f.expireLease();
      expect((await f.worker(undefined, c.mail)).settled?.state).toBe(c.state);
      expect(await f.actions()).toMatchObject([{ status: c.status }]);
      expect(f.world.mails.size).toBe(c.mails);
    },
    60_000,
  );

  it('shows Unknown with neither, and blocks another send', async () => {
    const f = await fixture();
    f.world.script = [
      () => ({ calls: [f.send('Hello')], report: finish }),
      () => ({ calls: [f.send('Hi again, in other words')], report: finish }),
      () => ({ calls: [], report: wait }),
    ];
    await f.killed(point('mail'));
    await f.expireLease();
    expect((await f.worker()).settled?.state).toBe('waiting');
    // The model was told, and its ending did not stand while the send was unresolved.
    expect(f.world.turns[1]?.unresolved).toMatchObject([{ status: 'unknown' }]);
    expect(await f.actions()).toMatchObject([
      { status: 'unknown', error_code: 'dispatch_unconfirmed' },
      { status: 'failed', error_code: 'effect_unresolved', dispatch_nonce: null },
    ]);
    expect(f.world.mailRequests).toHaveLength(1);
    expect((await f.job()).send_count).toBe(1);
  }, 60_000);
});

describe.concurrent('case 3: the appointment was committed and its result was lost', () => {
  it('recovers an appointment kept in the CRM', async () => {
    const f = await fixture();
    f.world.script = [() => ({ calls: [f.bookRecord], report: finish })];
    await f.killed(point('written'));
    const [original] = await f.appointments();
    await f.expireLease();
    expect((await f.worker()).settled?.state).toBe('done');
    expect(await f.appointments()).toEqual([original]);
    expect(await f.actions()).toMatchObject([{ status: 'done', result: { id: original?.id } }]);
    expect(f.world.turns).toHaveLength(1);
  }, 60_000);

  it('recovers an appointment kept by a provider', async () => {
    const f = await fixture();
    f.world.script = [() => ({ calls: [f.bookOutside], report: finish })];
    await f.killed(point('book'));
    await f.expireLease();
    expect((await f.worker()).settled?.state).toBe('done');
    expect([...f.world.bookings.values()]).toEqual(['appointment-1']);
    expect(await f.actions()).toMatchObject([{ status: 'done', result: { id: 'appointment-1' } }]);
    expect(f.world.turns).toHaveLength(1);
  }, 60_000);
});

describe.concurrent('case 4: attempts run out and the input comes back in a new run', () => {
  it('finds the earlier send, holds back new ones across wakes, and allows a follow-up later', async () => {
    const f = await fixture();
    f.world.script = [
      () => ({ calls: [f.send('Hello')] }),
      // Attempts 2 and 3 die while the model thinks. Their answers are lost.
      () => ({ calls: [], report: wait }),
      () => ({ calls: [], report: wait }),
      () => ({ calls: [f.send('Hello, rephrased')] }),
      () => ({ calls: [], report: wait }),
      () => ({ calls: [f.send('A fresh idea')] }),
      () => ({ calls: [], report: wait }),
      () => ({ calls: [f.send('Following up')], report: wait }),
    ];
    await f.killed(point('mail'));
    await f.expireLease();
    await f.killed(point('model'));
    await f.expireLease();
    await f.killed(point('model'));
    await f.expireLease();
    // The fourth claim ends the run and hands its delivery back.
    expect(await f.worker()).toMatchObject({ claimed: false });
    const [failed] = await f.run();
    expect(failed).toMatchObject({ state: 'failed', attempt: 3 });
    await f.passBackoff();

    expect((await f.worker()).settled?.state).toBe('waiting');
    const [, second] = await f.run();
    expect(second?.id).not.toBe(failed?.id);
    const newRun = required(f.world.turns[3]);
    expect(newRun.deliveries).toMatchObject([{ kind: 'start' }]);
    expect(newRun.decisions).toMatchObject([
      { run_id: failed?.id, calls: [{ status: 'unknown' }] },
    ]);
    expect(f.world.mails.size).toBe(1);

    // A later wake. The first decision belongs to settled history now; its send still blocks.
    await f.note('Any news?');
    expect((await f.worker()).settled?.state).toBe('waiting');
    expect(f.world.turns[5]?.decisions).toEqual([]);
    expect(f.world.turns[5]?.unresolved).toHaveLength(1);
    expect(f.world.mails.size).toBe(1);
    const [original, ...others] = await f.actions();
    expect(original).toMatchObject({ status: 'unknown', first_run_id: failed?.id });
    expect(others.map(({ error_code }) => error_code)).toEqual([
      'effect_unresolved',
      'effect_unresolved',
    ]);

    await f.receipt(required(original));
    await f.note('Please follow up');
    expect((await f.worker()).settled?.state).toBe('waiting');
    expect([...f.world.mails.values()].map(({ body }) => body)).toEqual(['Hello', 'Following up']);
    expect(f.world.turns).toHaveLength(8);
    expect((await f.job()).send_count).toBe(2);
  }, 120_000);

  it('carries out in the new run what was only saved, and reads news before ending', async () => {
    const f = await fixture();
    f.world.script = [
      () => ({ calls: [f.send('Hello')], report: finish }),
      () => ({ calls: [], report: finish }),
    ];
    await f.killed(point('saved'));
    for (let attempt = 2; attempt <= 3; attempt++) {
      await f.expireLease();
      await f.killed(point('claimed'));
    }
    await f.expireLease();
    expect(await f.worker()).toMatchObject({ claimed: false });
    await f.note('She called: Thursday is better');
    await f.passBackoff();
    expect((await f.worker()).settled?.state).toBe('done');
    const [failed, second] = await f.run();
    expect(await f.actions()).toMatchObject([
      { status: 'done', first_run_id: failed?.id, dispatch_run_id: second?.id },
    ]);
    expect(f.world.mails.size).toBe(1);
    // The saved ending had not read the note, so the model was asked again before the end.
    expect(f.world.turns).toHaveLength(2);
    expect(f.world.turns[1]?.deliveries.map(({ kind }) => kind)).toEqual(['start', 'note']);
  }, 120_000);
});

describe.concurrent('case 5: the worker dies inside a function that books, sends and writes', () => {
  it('runs the function again and repeats none of its steps', async () => {
    const f = await fixture();
    f.world.script = [() => ({ calls: [f.call()], report: finish })];
    await f.killed(point('written'));
    const [original] = await f.appointments();
    expect(original).toBeDefined();
    expect(f.world.mails.size).toBe(0);
    await f.expireLease();
    expect((await f.worker()).settled?.state).toBe('done');
    expect(await f.appointments()).toEqual([original]);
    expect(f.world.mailRequests).toHaveLength(1);
    expect(await f.stageWrites()).toHaveLength(1);
    expect(f.world.turns).toHaveLength(1);
    expect(await f.actions()).toMatchObject([
      { step: null, status: 'done', result: { appointment: original?.id } },
      { step: 'book', status: 'done', result: { id: original?.id } },
      { step: 'confirm', status: 'done' },
      { step: 'stage', status: 'done' },
    ]);
  }, 60_000);

  it('shows an error when a step comes back with a different request', async () => {
    const f = await fixture();
    f.world.script = [() => ({ calls: [f.call()], report: finish })];
    await f.killed(point('written'));
    f.world.slot = '11:00';
    for (let attempt = 2; attempt <= 3; attempt++) {
      await f.expireLease();
      await f.worker();
    }
    expect(await f.run()).toMatchObject([{ attempt: 3, state: 'failed' }]);
    expect(await f.job()).toMatchObject({ state: 'waiting', state_reason: 'intent_conflict' });
    expect((await f.appointments()).map(({ label }) => label)).toEqual(['Visit at 10:00']);
    expect(f.world.mails.size).toBe(0);
    expect(await f.stageWrites()).toHaveLength(0);
    expect(f.world.turns).toHaveLength(1);
  }, 60_000);

  it('stops at an unknown step, refuses a second call, and finishes once it is resolved', async () => {
    const f = await fixture();
    f.world.script = [
      () => ({ calls: [f.call({ careless: true })], report: finish }),
      () => ({ calls: [f.call()] }),
      () => ({ calls: [], report: wait }),
      () => ({ calls: [], report: finish }),
    ];
    await f.killed(point('mail'));
    await f.expireLease();
    expect((await f.worker()).settled?.state).toBe('waiting');
    expect(await f.actions()).toMatchObject([
      { step: null, status: 'unknown', error_code: 'step_unresolved' },
      { step: 'book', status: 'done' },
      { step: 'confirm', status: 'unknown' },
      { step: null, status: 'failed', error_code: 'effect_unresolved' },
    ]);
    // The code ignores the error of its send. Its next step still does not run.
    expect(await f.stageWrites()).toHaveLength(0);

    await f.receipt(required((await f.actions())[2]));
    await f.note('The provider confirmed it');
    expect((await f.worker()).settled?.state).toBe('done');
    expect(f.world.turns[3]?.recovered).toMatchObject([
      { operation: 'bookAndConfirm', status: 'done' },
    ]);
    expect(await f.stageWrites()).toHaveLength(1);
    expect(await f.appointments()).toHaveLength(1);
    expect(f.world.mailRequests).toHaveLength(1);
  }, 90_000);
});
