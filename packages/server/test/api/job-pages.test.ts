import { createHash, randomUUID } from 'node:crypto';
import { checkJobPlan, executeJobPlan } from '@retainer/runner/job';
import {
  JOB_PAGE_LINK_OPERATION,
  JOB_SDK_VERSION,
  type JobEffectRequest,
  type JobInvocation,
  type JobPlanVersionInput,
  jobReportSchema,
} from '@retainer/shared';
import { generateKeyPair } from 'jose';
import { expect, it } from 'vitest';
import { createJobsApi } from '../../src/api/routes/jobs-service.js';
import type { Caller } from '../../src/caller.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { inWorkspace } from '../../src/db/tx.js';
import { RunTokens } from '../../src/extension-runtime/tokens.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { JobEngine } from '../../src/job-runtime/engine.js';
import { JobActionBroker } from '../../src/jobs/action-broker.js';
import { enqueueJobAgent, jobAgentTool, jobAgentWorker } from '../../src/jobs/agent-bridge.js';
import { jobCapabilities } from '../../src/jobs/capabilities.js';
import { jobSdkDescription } from '../../src/jobs/check.js';
import { jobPageLinks } from '../../src/jobs/page-links.js';
import { jobRecordActions } from '../../src/jobs/record-actions.js';
import { Jobs } from '../../src/jobs/service.js';
import {
  createPage,
  listPageLinks,
  openPage,
  type PagesHost,
  publishPage,
  revokePageLink,
  unpublishPage,
} from '../../src/pages/service.js';
import { JobReads } from '../../src/reads/jobs.js';
import { createRecord, mergeRecord, patchRecord } from '../../src/records/service.js';
import { runSchemaChange } from '../../src/schema-engine/engine.js';
import { startTestApp } from '../helpers/app.js';
import { holdLock, lockWaiters, useTestDatabase } from '../helpers/db.js';
import { workspaceWithMembers } from '../helpers/members.js';

const db = useTestDatabase();
const origin = 'https://retainer.invalid';
const pagesOrigin = 'https://pages.invalid';
const done =
  "export async function main() { return { ending: { kind: 'finish', outcome: 'Done' }, notes: {}, log: '', changed: false }; }";

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('fixture row missing');
  return value;
}

/** A clinic with one published quote page and one draft, two patients and an admin. */
async function clinic() {
  const { workspaceId, boss } = await workspaceWithMembers(db.owner, { name: 'Job pages' });
  const userId = boss.id;
  const session = randomUUID();
  await db.owner`insert into sessions(token,user_id,expires_at)
    values(${session},${userId},now()+interval '1 hour')`;
  const owner = {
    workspaceId,
    userId,
    actor: { type: 'user', id: userId },
    scopes: ['read', 'write', 'admin'],
    person: { id: userId, name: boss.name, check: { kind: 'session', token: session } },
  } satisfies Caller;
  const sql = db.connect({ role: RUNTIME_ROLE });
  const host: PagesHost = { sql, origin: pagesOrigin };
  const page = async (title: string) =>
    (
      await createPage(host, owner, {
        title,
        html: '<p id="name"></p>',
        parameters: [
          {
            key: 'patient',
            label: 'Patient',
            type: 'record',
            object: 'person',
            recipient: true,
            fields: { patientName: 'name' },
          },
          { key: 'fit', label: 'Why it fits', type: 'text' },
        ],
      })
    ).id;
  const quote = await page('Quote');
  await publishPage(host, owner, quote, 1);
  const draft = await page('Draft');
  const [object] = await db.owner<{ id: string }[]>`select id from object_types
    where workspace_id=${workspaceId} and name_singular='person'`;
  const person = async (first: string) =>
    (await createRecord(sql, owner, 'person', { name: { first } })).id;
  return {
    workspaceId,
    owner,
    sql,
    host,
    quote,
    draft,
    personObject: required(object).id,
    dana: await person('Dana'),
    noa: await person('Noa'),
  };
}
type World = Awaited<ReturnType<typeof clinic>>;

/** One approved plan, its started job and that job's claimed run. */
async function pageJob(
  world: World,
  options: {
    pages?: string[] | false;
    records?: boolean;
    fence?: string[];
    agent?: boolean;
    source?: string;
  } = {},
) {
  const { workspaceId, owner, sql } = world;
  const agent = options.agent ?? false;
  const pages = options.pages ?? [world.quote];
  const source = options.source ?? done;
  const jobs = new Jobs(sql, { approvalSecret: 'job-pages-test-approval-secret' });
  const api = createJobsApi(sql, jobs, {
    catalog: new ExtensionCatalog().runtime,
    agent,
    model: false,
  });
  const engine = new JobEngine(sql, 'job-pages-test-ending-secret');
  const unavailable = async () => {
    throw new Error('this job has no tools');
  };
  const broker = new JobActionBroker({
    sql,
    engine,
    tool: { enqueue: unavailable, retry: unavailable },
    recordWrite: jobRecordActions(sql),
    pageLink: jobPageLinks(sql, pagesOrigin),
    agent: { enqueue: enqueueJobAgent },
  });
  const definition: JobPlanVersionInput = {
    name: 'Send the quote',
    goal: 'Send the quote',
    completionCriteria: 'The quote was sent',
    source,
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    grantCeiling: {
      records:
        options.records === false
          ? []
          : [{ operation: 'records.get', objectTypeId: world.personObject }],
      ...(options.fence ? { fence: { family: options.fence } } : {}),
      model: agent,
      ...(pages ? { pages } : {}),
      tools: [],
    },
    limits: { maxRuns: 5, maxDays: 1, maxSends: 0, runSeconds: 60 },
    intentSteps: {
      ...(pages ? { quote: { scope: 'job', operation: JOB_PAGE_LINK_OPERATION } } : {}),
      ...(agent ? { visit: { scope: 'batch', operation: 'agent.turn' } } : {}),
    },
  };
  const plan = await jobs.createPlan(owner, 'one_off');
  const version = await jobs.createVersion(owner, plan.id, definition);
  const checked = await checkJobPlan(
    source,
    await jobSdkDescription(sql, workspaceId, version, new ExtensionCatalog().runtime, {
      agent,
      model: false,
    }),
    AbortSignal.timeout(20_000),
  );
  await jobs.recordValidation(workspaceId, plan.id, version.id, {
    status: 'valid',
    sourceDigest: version.source_digest,
    sdkVersion: version.sdk_version,
    artifact: checked.artifact ?? {
      sdkVersion: JOB_SDK_VERSION,
      sourceDigest: version.source_digest,
      sdkDigest: 'a'.repeat(64),
      compiledDigest: createHash('sha256').update(source).digest('hex'),
      javascript: source,
    },
  });
  const input = { expectedVersionId: version.id, input: {}, focusRecordId: world.dana };
  const approval = await api.prepare(owner, plan.id, input);
  const started = await jobs.start(
    owner,
    plan.id,
    { ...input, approvalProof: approval.approvalProof },
    randomUUID(),
  );
  const jobId = required(started.jobId);
  const run = required(await engine.claim(workspaceId, jobId));
  return {
    jobs,
    broker,
    planId: plan.id,
    definition,
    jobId,
    run,
    lease: run.lease,
    approval,
    checked,
  };
}
type Job = Awaited<ReturnType<typeof pageJob>>;

const link = (job: Job, input: Record<string, unknown>, item = 'first') =>
  job.broker.invoke(job.lease, {
    kind: 'page_link',
    operation: JOB_PAGE_LINK_OPERATION,
    intent: { scope: 'job', step: 'quote', item },
    input,
  } as JobEffectRequest);

const links = (world: World) =>
  listPageLinks(world.host, world.owner, world.quote, { limit: 50 }).then(({ items }) => items);

it('makes a page link from plan code, filled for the patient, and types it only with the grant', async () => {
  const world = await clinic();
  const source = `
    export async function main({ job, retainer }: JobContext): Promise<JobReport> {
      const made = await retainer.pages.link(
        { scope: 'job', step: 'quote', item: 'first' },
        { page: '${world.quote}', inputs: { patient: job.focusRecordId, fit: 'It is gentle.' } },
      );
      if (made.status !== 'done') throw new Error('no link');
      return { ending: { kind: 'finish', outcome: made.result.url }, notes: made.result.data, log: '', changed: true };
    }`;
  const without = await pageJob(world, { source, pages: false });
  expect(without.checked.artifact).toBeUndefined();
  expect(JSON.stringify(without.checked)).toContain('pages');

  const job = await pageJob(world, { source });
  expect(job.checked.artifact, JSON.stringify(job.checked)).toBeDefined();
  expect(job.approval.permissions).toContain('Make links to the page “Quote”');
  const { privateKey, publicKey } = await generateKeyPair('EdDSA');
  const tokens = new RunTokens({
    issuer: origin,
    keyId: 'test',
    signingKey: privateKey,
    verificationKey: publicKey,
  });
  const app = startTestApp(db, { runTokens: tokens, jobRuntime: job.broker });
  const effectsUntil = required(job.run.run.effects_until);
  const invocation: JobInvocation = {
    kind: 'job_plan',
    protocolVersion: 1,
    releaseDigest: 'a'.repeat(64),
    jobId: job.jobId,
    runId: job.lease.runId,
    attempt: job.run.run.attempt,
    apiOrigin: origin,
    deadline: effectsUntil.toISOString(),
    artifact: required(job.checked.artifact),
    runToken: await tokens.issueJob(job.lease, effectsUntil),
  };
  const result = await executeJobPlan(invocation, AbortSignal.timeout(15_000), app.inProcessFetch);
  expect(result, JSON.stringify(result)).toMatchObject({ status: 'succeeded' });
  const { ending, notes } = jobReportSchema.parse((result.output as { report: unknown }).report);
  expect(notes).toEqual({ patientName: 'Dana', fit: 'It is gentle.' });
  const url = ending.kind === 'finish' ? ending.outcome : '';
  expect(url).toMatch(/^https:\/\/pages\.invalid\/p\/.+/);
  const opened = await openPage(db.owner, required(url.split('/p/')[1]));
  expect(JSON.stringify(opened)).toContain('It is gentle.');

  expect(await links(world)).toMatchObject([
    {
      status: 'active',
      version: 1,
      recipient: { id: world.dana, parameter: 'patient' },
      createdBy: { type: 'agent', id: job.jobId, name: 'Send the quote' },
    },
  ]);
  // The address opens the page for anyone, so the ledger keeps only the link's ID.
  const [action] = await db.owner`select a.effect_class,a.status,a.result,j.send_count
    from job_actions a join jobs j on j.id=a.job_id where a.job_id=${job.jobId}`;
  expect(action).toEqual({
    effect_class: 'write',
    status: 'done',
    result: { id: expect.any(String) },
    send_count: 0,
  });
});

it('returns the same link for the same intent, even when two attempts race', async () => {
  const world = await clinic();
  const job = await pageJob(world);
  const input = { page: world.quote, inputs: { patient: world.dana } };
  const [first, second] = await Promise.all([link(job, input), link(job, input)]);
  expect(first).toMatchObject({ status: 'done', result: { data: { patientName: 'Dana' } } });
  expect(second).toEqual(first);
  expect(await links(world)).toHaveLength(1);

  // A link keeps what it was made with. A new item gives the record as it is now.
  await patchRecord(world.sql, world.owner, world.dana, {
    values: { name: { first: 'Dana Levi' } },
  });
  expect(await link(job, input)).toEqual(first);
  expect(await link(job, input, 'second')).toMatchObject({
    result: { data: { patientName: 'Dana Levi' } },
  });
  await expect(link(job, { ...input, inputs: { patient: world.noa } })).rejects.toMatchObject({
    code: 'intent_conflict',
  });
  expect(await links(world)).toHaveLength(2);
  const { id } = first.result as { id: string };
  await revokePageLink(world.host, world.owner, id);
  await expect(link(job, input)).rejects.toMatchObject({ code: 'page_link_closed' });
});

it('refuses pages the plan does not name, records it may not read, and pages that are not published', async () => {
  const world = await clinic();
  await expect(pageJob(world, { pages: [world.draft] })).rejects.toThrow(/published pages/);
  await expect(pageJob(world, { pages: [randomUUID()] })).rejects.toThrow(/published pages/);

  await publishPage(world.host, world.owner, world.draft, 1);
  const job = await pageJob(world);
  const inputs = { patient: world.dana };
  await expect(link(job, { page: world.draft, inputs })).rejects.toMatchObject({
    code: 'job_operation_forbidden',
  });
  await expect(link(job, { page: world.quote })).rejects.toMatchObject({
    code: 'invalid_page_inputs',
  });
  const blind = await pageJob(world, { records: false });
  await expect(link(blind, { page: world.quote, inputs })).rejects.toMatchObject({ status: 403 });

  await unpublishPage(world.host, world.owner, world.quote);
  await expect(link(job, { page: world.quote, inputs })).rejects.toMatchObject({
    code: 'page_not_published',
  });
  const [counts] =
    await db.owner`select (select count(*)::int from page_links where workspace_id=${world.workspaceId}) as links,
    (select count(*)::int from job_actions where kind='page_link'
      and workspace_id=${world.workspaceId}) as actions`;
  expect(counts).toEqual({ links: 0, actions: 0 });
});

it('keeps a fenced job to its own family’s records', async () => {
  const world = await clinic();
  const job = await pageJob(world, { fence: [] });
  const outside = [
    { inputs: { patient: world.noa } },
    { inputs: { patient: world.dana }, context: [world.noa] },
  ];
  for (const input of outside)
    await expect(link(job, { page: world.quote, ...input })).rejects.toThrow();
  expect(await links(world)).toHaveLength(0);
  expect(await link(job, { page: world.quote, inputs: { patient: world.dana } })).toMatchObject({
    status: 'done',
    result: { data: { patientName: 'Dana' } },
  });
});

it('refuses before it says anything about the page or its records', async () => {
  const world = await clinic();
  const job = await pageJob(world);
  // An unpublished page, a page that does not exist and bad inputs all look the same.
  for (const page of [world.draft, randomUUID()])
    await expect(link(job, { page, inputs: { nonsense: 1 } })).rejects.toMatchObject({
      code: 'job_operation_forbidden',
    });
  const company = await createRecord(world.sql, world.owner, 'company', { name: 'Acme' });
  const refusals = await Promise.all(
    [company.id, randomUUID()].map((patient) =>
      link(job, { page: world.quote, inputs: { patient, nonsense: 1 } }).then(
        () => 'made a link',
        (error) => error.message as string,
      ),
    ),
  );
  expect(refusals[0]).toContain('grant records.get');
  expect(refusals[1]).toBe(refusals[0]);
});

/** Dana's child, in the family of a job that follows the `children` side of the relation. */
async function family(world: World) {
  await inWorkspace(world.sql, world.workspaceId, (tx) =>
    runSchemaChange(tx, {
      ...world.owner,
      operations: [
        {
          op: 'create_field',
          object: 'person',
          field: {
            name: 'parent',
            label: 'Parent',
            type: 'relation',
            settings: { targetObject: 'person', inverseField: 'children' },
          },
        },
      ],
    }),
  );
  const child = await createRecord(world.sql, world.owner, 'person', {
    name: { first: 'Tal' },
    parent: world.dana,
  });
  const [field] = await db.owner<{ key: string }[]>`select key from fields
    where workspace_id=${world.workspaceId} and name='children'`;
  return { child: child.id, fence: [required(field).key] };
}

it('stops handing out a link once its record has left the family or the grant', async () => {
  const world = await clinic();
  const { child, fence } = await family(world);
  const job = await pageJob(world, { fence });
  const input = { page: world.quote, inputs: { patient: child } };
  expect(await link(job, input)).toMatchObject({ result: { data: { patientName: 'Tal' } } });

  await db.owner`update jobs set authority=jsonb_set(authority,'{records}','[]') where id=${job.jobId}`;
  await expect(link(job, input)).rejects.toMatchObject({ status: 403 });
  await db.owner`update jobs set authority=jsonb_set(authority,'{records}',
    ${db.owner.json([{ operation: 'records.get', objectTypeId: world.personObject }])})
    where id=${job.jobId}`;
  expect(await link(job, input)).toMatchObject({ status: 'done' });

  await patchRecord(world.sql, world.owner, child, { values: { parent: null } });
  await expect(link(job, input)).rejects.toMatchObject({ code: 'job_family_fence' });
});

it('takes the ID of a record that was merged into one of the family', async () => {
  const world = await clinic();
  const { child, fence } = await family(world);
  const old = await createRecord(world.sql, world.owner, 'person', { name: { first: 'Tali' } });
  await mergeRecord(world.sql, world.owner, child, { recordId: old.id });
  const job = await pageJob(world, { fence });
  const input = { page: world.quote, inputs: { patient: old.id } };
  const made = await link(job, input);
  // The merge kept the newer name.
  expect(made).toMatchObject({ status: 'done', result: { data: { patientName: 'Tali' } } });
  expect(await link(job, input)).toEqual(made);
  expect(
    await db.owner`select record_id from page_link_records where workspace_id=${world.workspaceId}`,
  ).toEqual([{ record_id: child }]);
});

it('reads the family again after waiting for the page', async () => {
  const world = await clinic();
  const { child, fence } = await family(world);
  const job = await pageJob(world, { fence });
  const { release } = await holdLock(
    db,
    (tx) => tx`select 1 from pages where id=${world.quote} for update`,
  );
  const waiting = link(job, { page: world.quote, inputs: { patient: child } }).catch(
    (error) => error,
  );
  await lockWaiters(db, 1);
  await patchRecord(world.sql, world.owner, child, {
    values: { parent: null, name: { first: 'Private' } },
  });
  await release();
  expect(await waiting).toMatchObject({ code: 'job_family_fence' });
  const [counts] = await db.owner`select
    (select count(*)::int from page_links where workspace_id=${world.workspaceId}) as links,
    (select count(*)::int from job_actions where job_id=${job.jobId}) as actions`;
  expect(counts).toEqual({ links: 0, actions: 0 });
});

it('shows each version of a plan its own pages', async () => {
  const world = await clinic();
  const { jobs, planId, definition } = await pageJob(world);
  const { pages: _, ...grantCeiling } = definition.grantCeiling;
  await jobs.createVersion(world.owner, planId, { ...definition, grantCeiling, intentSteps: {} });
  const plan = await new JobReads(world.sql).plan(world.owner, planId);
  const pages = plan.versions.map(({ number, access }) => ({
    number,
    pages: access.flatMap((item) => (item.kind === 'page' ? [item.pageId] : [])),
  }));
  expect(pages).toEqual([
    { number: 2, pages: [] },
    { number: 1, pages: [world.quote] },
  ]);
});

it('lists published pages with their parameters among what a plan can ask for', async () => {
  const world = await clinic();
  const { pages } = await jobCapabilities(world.sql, world.owner, {
    catalog: new ExtensionCatalog().runtime,
    model: false,
    agent: false,
  });
  expect(pages).toEqual([
    {
      id: world.quote,
      title: 'Quote',
      parameters: [
        expect.objectContaining({ key: 'patient', object: 'person', recipient: true }),
        { key: 'fit', label: 'Why it fits', type: 'text' },
      ],
    },
  ]);
});

it('offers the job’s agent create_page_link through a slot, only with the grant', async () => {
  const world = await clinic();
  const visit = async (granted: boolean) => {
    const job = await pageJob(world, { agent: true, ...(granted ? {} : { pages: false }) });
    const runtimeSecret = 'job-pages-agent-runtime-secret';
    const app = startTestApp(db, {
      jobRuntime: Object.assign(job.broker, { agentTool: jobAgentTool(world.sql, job.broker) }),
      agent: { runtimeSecret },
    });
    await job.broker.invoke(job.lease, {
      kind: 'agent_call',
      operation: 'agent.turn',
      intent: { scope: 'batch', step: 'visit', item: 'one' },
      input: {
        instructions: 'Send the quote.',
        slots: granted ? [{ scope: 'job', step: 'quote', item: 'first' }] : [],
      },
    });
    type Delivery = { sessionId: string; jobToken: string };
    let resolve!: (task: Delivery) => void;
    const promise = new Promise<Delivery>((settle) => {
      resolve = settle;
    });
    const stop = new AbortController();
    const drive = jobAgentWorker({
      sql: world.sql,
      catalog: new ExtensionCatalog().runtime,
      context: (lease) => job.broker.context(lease),
      driver: {
        async deliver(task) {
          resolve(task);
        },
        async deliverCustomer() {
          throw new Error('unexpected voice agent');
        },
      },
    })({ lease: job.lease, effectsUntil: required(job.run.run.effects_until) }, stop.signal);
    try {
      const { sessionId, jobToken } = await Promise.race([
        promise,
        drive.then(() => {
          throw new Error('job agent worker ended before delivery');
        }),
      ]);
      const url = `/v1/agent/runtime/sessions/${sessionId}`;
      const claimed = await app.request(`${url}/claim`, {
        key: runtimeSecret,
        body: { job: jobToken },
      });
      expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
      const answer = await app.request(`${url}/tools/create_page_link`, {
        key: claimed.body.turnToken,
        body: {
          toolCallId: 'link-1',
          input: { slot: '0', input: { page: world.quote, inputs: { patient: world.dana } } },
        },
      });
      const tools = claimed.body.session.tools as { name: string }[];
      return { tools: tools.map(({ name }) => name), answer: answer.body };
    } finally {
      stop.abort();
      await drive;
    }
  };
  const without = await visit(false);
  expect(without.tools).not.toContain('create_page_link');
  expect(without.answer).toMatchObject({ ok: false });
  const granted = await visit(true);
  expect(granted.tools).toContain('create_page_link');
  expect(granted.answer, JSON.stringify(granted.answer)).toMatchObject({
    ok: true,
    output: { url: expect.stringMatching(/^https:\/\/pages\.invalid\/p\//) },
  });
  expect(await links(world)).toHaveLength(1);
});
