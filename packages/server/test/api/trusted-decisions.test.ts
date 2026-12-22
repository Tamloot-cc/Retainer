import { randomUUID } from 'node:crypto';
import { resendInboxManifest } from '@retainer/runner/resend-inbox-contract';
import type {
  AgentChanges,
  AutomationChangeInput,
  AutomationDetail,
  AutomationStatus,
  InboxAddressCheck,
  SchemaDescription,
  VoiceLineResult,
} from '@retainer/shared';
import { expect, it } from 'vitest';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { assignCustomerNumber } from '../../src/operator/customer-numbers.js';
import { deliverMail } from '../../src/worker/mail.js';
import { ORIGIN } from '../helpers/accounts.js';
import { callTool } from '../helpers/app.js';
import { authoringHelpers, type Fixture } from '../helpers/automation-authoring.js';
import { useTestDatabase } from '../helpers/db.js';
import { extensionFixture, testCompanyBinding } from '../helpers/extensions.js';

// The decisions a trusted agent makes besides publishing, and the ones that
// stay with the person (docs/specs/agent-trust.md 4, 7, 9).

const db = useTestDatabase({ perTestPools: true });
const { fixture, cliAccess, oauth, chat, settle, stepDraft, reviewedVersion } =
  authoringHelpers(db);

type Answer = { error: { code: string; message: string; details?: Record<string, unknown> } };

async function agent(f: Fixture, trust = true, cookie = f.admin.cookie) {
  const { client } = await oauth(f, cookie, false, 'read write', trust);
  const call = async <T = AutomationStatus>(name: string, input: Record<string, unknown>) => {
    const result = await callTool<T>(client, name, input);
    expect(result.isError, JSON.stringify(result.body)).toBe(false);
    return result.body;
  };
  const refused = async (name: string, input: Record<string, unknown>) => {
    const result = await callTool<Answer>(client, name, input);
    expect(result.isError, JSON.stringify(result.body)).toBe(true);
    return result.body.error;
  };
  return { client, call, refused };
}
type Agent = Awaited<ReturnType<typeof agent>>;

const create = (candidate: Record<string, unknown>) => ({
  request: { intent: 'create', idempotencyKey: randomUUID(), candidate },
});
const stateOf = async (table: 'jobs' | 'job_plans', id: string) =>
  (
    await db.owner<
      { state: string }[]
    >`select ${db.owner(table === 'jobs' ? 'state' : 'status')} as state
      from ${db.owner(table)} where id=${id}`
  )[0]?.state;

async function livePlan(f: Fixture, { call }: Agent, candidate: Record<string, unknown> = {}) {
  const prepared = await call(
    'prepare_automation',
    create({ kind: 'shared', version: reviewedVersion, ...candidate }),
  );
  await settle(f);
  const { planId, versionId } = stepDraft(prepared);
  expect(await stateOf('job_plans', planId)).toBe('active');
  return { planId, versionId, requestId: prepared.requestId };
}

/** One change to an automation, on the revision its page shows now. */
async function change(
  { call }: Agent,
  target: { kind: 'job' | 'plan' | 'voice_agent'; id: string },
  input: Pick<AutomationChangeInput, 'action'> & Partial<AutomationChangeInput>,
) {
  const { revision } = await call<AutomationDetail>('get_automation', { target });
  return {
    target,
    component: { kind: target.kind },
    expectedRevision: revision,
    idempotencyKey: randomUUID(),
    ...input,
  };
}

async function liveVoice(f: Fixture, { call }: Agent, name = 'Reception') {
  const [event] = await db.owner<{ id: string }[]>`select universal_id as id from object_types
    where workspace_id=${f.workspace.id} and name_singular='conversation'`;
  const status = await call(
    'prepare_automation',
    create({
      kind: 'voice_agent',
      definition: {
        name,
        language: 'English',
        instructions: 'Answer calls for the clinic.',
        event: event?.id,
        voice: { greeting: 'Hello.', style: '' },
      },
    }),
  );
  return status.steps.find(({ kind }) => kind === 'voice_agent')?.ref?.id as string;
}
let next = 300;
async function addNumber(f: Fixture) {
  const number = `+12025550${next++}`;
  await assignCustomerNumber(db.owner, {
    number,
    providerId: `PN${randomUUID().replaceAll('-', '')}`,
    workspace: f.workspace.id,
    confirmWorkspace: f.workspace.id,
  });
  const [row] = await db.owner<
    { id: string }[]
  >`select id from customer_numbers where number=${number}`;
  return { id: row?.id as string, number };
}

it('raises a live plan’s limits, and restores the earlier version, without an approval', async () => {
  const f = await fixture();
  const a = await agent(f);
  const { planId, versionId } = await livePlan(f, a);
  const target = { kind: 'plan' as const, id: planId };
  const { revision } = await a.call<AutomationDetail>('get_automation', { target });
  const edit = await a.call('prepare_automation', {
    request: {
      intent: 'edit',
      target,
      component: { kind: 'plan' },
      expectedRevision: revision,
      candidate: {
        kind: 'shared',
        version: { ...reviewedVersion, limits: { maxRuns: 5, maxDays: 3, maxSends: 0 } },
      },
      idempotencyKey: randomUUID(),
    },
  });
  await settle(f);
  const live = async () =>
    (
      await db.owner<{ id: string; limits: { maxRuns: number } }[]>`select v.id,v.limits
        from job_plans p join job_plan_versions v on v.id=p.active_version_id where p.id=${planId}`
    )[0];
  expect(await live()).toMatchObject({ id: stepDraft(edit).versionId, limits: { maxRuns: 5 } });
  const after = await a.call<AutomationDetail>('get_automation', { target });
  const restored = await a.call('prepare_automation', {
    request: {
      intent: 'restore',
      target,
      expectedRevision: after.revision,
      versionId,
      idempotencyKey: randomUUID(),
    },
  });
  await settle(f);
  expect(restored.needsDecision).toBeUndefined();
  expect((await live())?.limits.maxRuns).toBe(1);
  await a.client.close();
});

it('says a plan with no new power is live once the checker applied it', async () => {
  const f = await fixture();
  const { version } = authoringHelpers(db);
  for (const surface of ['mcp', 'cli'] as const) {
    const candidate = { kind: 'one_off', version, focusRecordId: f.record, input: {} };
    const a = await agent(f);
    const cli = surface === 'cli' ? await cliAccess(f, true) : undefined;
    const { requestId } = cli
      ? await cli.client.prepareAutomation(create(candidate).request as never)
      : await a.call('prepare_automation', create(candidate));
    await settle(f);
    const status = await a.call('get_automation_status', { requestId });
    expect(status).toMatchObject({ applied: true, complete: true, undo: { id: requestId } });
    expect(status.goingLive).toBeUndefined();
    await a.client.close();
  }
});

it('schedules a one-off that uses a model for later', async () => {
  const f = await fixture();
  const a = await agent(f);
  const prepared = await a.call(
    'prepare_automation',
    create({
      kind: 'one_off',
      version: reviewedVersion,
      focusRecordId: f.record,
      input: {},
      startAt: { at: '2099-01-05T09:00:00.000Z', timeZone: 'UTC' },
    }),
  );
  await settle(f);
  const { planId } = stepDraft(prepared);
  expect(
    await db.owner`select start_at is not null as scheduled,runs_started from jobs where plan_id=${planId}`,
  ).toEqual([{ scheduled: true, runs_started: 0 }]);
  await a.client.close();
});

it('asks what happens to running jobs before a plan is archived, then does what the person said', async () => {
  const f = await fixture();
  const a = await agent(f);
  const { planId, versionId } = await livePlan(f, a);
  const started = await f.browser(
    `/v1/job-plans/${planId}/jobs`,
    { expectedVersionId: versionId, input: {} },
    undefined,
    randomUUID(),
  );
  expect(started.status, await started.clone().text()).toBeLessThan(300);
  const target = { kind: 'plan' as const, id: planId };
  const refusal = await a.refused(
    'request_automation_change',
    await change(a, target, { action: 'archive' }),
  );
  expect(refusal).toMatchObject({
    code: 'choice_required',
    details: { choices: ['live'], impact: { live: 1 } },
  });
  expect(await stateOf('job_plans', planId)).toBe('active');
  // The person's answer in chat is enough. No page, no approval.
  const done = await a.call(
    'request_automation_change',
    await change(a, target, { action: 'archive', live: 'stop' }),
  );
  expect(done).toMatchObject({ applied: true });
  expect(await stateOf('job_plans', planId)).toBe('archived');
  const [job] = await db.owner<{ state: string }[]>`select state from jobs where plan_id=${planId}`;
  expect(job?.state).toBe('stopped');
  // Deleting it for good is a person's, however much they trust the agent.
  expect(
    await a.call('request_automation_change', await change(a, target, { action: 'delete' })),
  ).toMatchObject({ needsDecision: { reason: 'permanent_deletion' }, complete: false });
  expect(await stateOf('job_plans', planId)).toBe('archived');
  await a.client.close();
});

it('closes a missed start, and an untrusted agent gets a link for the same request', async () => {
  const f = await fixture();
  const a = await agent(f);
  const prepared = await a.call(
    'prepare_automation',
    create({
      kind: 'one_off',
      version: reviewedVersion,
      focusRecordId: f.record,
      input: {},
      startAt: { at: '2099-01-05T09:00:00.000Z', timeZone: 'UTC' },
    }),
  );
  await settle(f);
  const [job] = await db.owner<{ id: string }[]>`update jobs
    set start_at=now()-interval '3 hours' where plan_id=${stepDraft(prepared).planId} returning id`;
  const target = { kind: 'job' as const, id: job?.id as string };
  const plain = await agent(f, false, f.admin.cookie);
  const link = await plain.call(
    'request_automation_change',
    await change(plain, target, { action: 'close_missed_start' }),
  );
  expect(link.needsDecision).toBeTruthy();
  expect(link.applied).toBeUndefined();
  await plain.client.close();
  const again = await agent(f);
  expect(
    await again.call(
      'request_automation_change',
      await change(again, target, { action: 'close_missed_start' }),
    ),
  ).toMatchObject({ applied: true });
  expect(await stateOf('jobs', target.id)).toBe('expired');
  await again.client.close();
});

it('sends again when the first result is unknown, once the person asked', async () => {
  const f = await fixture();
  const a = await agent(f);
  const prepared = await a.call(
    'prepare_automation',
    create({
      kind: 'one_off',
      version: { ...reviewedVersion, limits: { ...reviewedVersion.limits, maxSends: 2 } },
      focusRecordId: f.record,
      input: {},
    }),
  );
  await settle(f);
  const [job] = await db.owner<{ id: string }[]>`select id from jobs
    where plan_id=${stepDraft(prepared).planId}`;
  const target = { kind: 'job' as const, id: job?.id as string };
  const [runId, actionId] = [randomUUID(), randomUUID()];
  await db.owner`insert into job_runs(id,workspace_id,job_id,number,state,retry_until,available_at,claimed_at,notes_at_claim)
    values(${runId},${f.workspace.id},${target.id},1,'settled',now(),now(),now(),'{}')`;
  await db.owner`insert into job_actions(id,workspace_id,job_id,first_run_id,intent_key,kind,operation,request_hash,
      request,status,effect_class,created_by)
    values(${actionId},${f.workspace.id},${target.id},${runId},'send','tool','gmail.send','hash','{}','unknown',
      'send',${db.owner.json({ type: 'system', id: 'test' })})`;
  const input = {
    action: 'send_again' as const,
    component: { kind: 'job_action' as const, actionId },
  };
  expect(await a.call('request_automation_change', await change(a, target, input))).toMatchObject({
    applied: true,
  });
  expect(
    await db.owner`select retry_of from job_actions where job_id=${target.id} and retry_of is not null`,
  ).toEqual([{ retry_of: actionId }]);
  await a.client.close();
});

it('moves a phone number, says who answered before, and undoes it', async () => {
  const f = await fixture();
  const { id: numberId, number } = await addNumber(f);
  const a = await agent(f);
  const [one, two] = [await liveVoice(f, a, 'One'), await liveVoice(f, a, 'Two')];
  const line = (agentId: string | null) => ({ line: { kind: 'phone', numberId, agentId } });
  expect(await a.call<VoiceLineResult>('set_voice_line', line(one))).toMatchObject({
    number,
    previous: null,
  });
  const moved = await a.call<Extract<VoiceLineResult, { kind: 'phone' }>>(
    'set_voice_line',
    line(two),
  );
  expect(moved.previous).toEqual({ agentId: one, name: 'One' });
  const answers = async () =>
    (
      await db.owner<{ agent_id: string }[]>`select agent_id from voice_agent_lines
        where number_id=${numberId} and detached_at is null`
    ).map(({ agent_id }) => agent_id);
  expect(await answers()).toEqual([two]);
  await a.call<VoiceLineResult>('set_voice_line', { line: moved.undo });
  expect(await answers()).toEqual([one]);
  await a.client.close();
  // An Editor's agent cannot, even trusted: numbers are an Admin's.
  const editor = await agent(f, true, f.named.cookie);
  expect((await editor.refused('set_voice_line', line(two))).code).toBe('trust_required');
  expect(await answers()).toEqual([one]);
  await editor.client.close();
});

it('installs, disables and enables an extension, and leaves removing it to a person', async () => {
  const manifest = extensionFixture({
    scopes: ['read', 'write'],
    bindings: [testCompanyBinding],
    execution: 'standalone',
  });
  const f = await fixture(new ExtensionCatalog([{ manifest, actorCeiling: 'integration' }]));
  const input = { registrationId: manifest.universalId, version: manifest.version, settings: {} };
  const plain = await agent(f, false);
  expect(
    (
      await plain.refused('install_extension', {
        install: { ...input, planDigest: 'a'.repeat(64), idempotencyKey: randomUUID() },
      })
    ).code,
  ).toBe('trust_required');
  await plain.client.close();
  const a = await agent(f);
  const listed = await a.call<{ catalog: { manifest: { universalId: string } }[] }>(
    'list_extensions',
    { catalog: true },
  );
  expect(listed.catalog.map((release) => release.manifest.universalId)).toContain(
    manifest.universalId,
  );
  const { planDigest } = await a.call<{ planDigest: string }>('preview_extension', input);
  const { id } = await a.call<{ id: string }>('install_extension', {
    install: { ...input, planDigest, idempotencyKey: randomUUID() },
  });
  const [row] = await db.owner<{ by: { type: string; id: string; via: string } }[]>`
    select created_by as by from extension_installations where id=${id}`;
  expect(row?.by).toMatchObject({ type: 'user', id: f.admin.userId, via: 'Claude' });
  expect(await a.call('change_extension', { id, state: 'disabled' })).toMatchObject({
    state: 'disabled',
  });
  expect(await a.call('change_extension', { id, state: 'enabled' })).toMatchObject({ id });
  expect(await a.refused('change_extension', { id, state: 'removed' })).toMatchObject({
    code: 'person_required',
    details: { reason: 'permanent_deletion', decides: 'A workspace Admin' },
  });
  await a.client.close();
});

it('installs Resend Inbox at the address its Admin confirmed', async () => {
  const manifest = resendInboxManifest({
    packageDigest: 'a'.repeat(64),
    handlerDigest: 'b'.repeat(64),
    runtimeContract: 1,
  });
  const f = await fixture(new ExtensionCatalog([{ manifest, actorCeiling: 'integration' }]));
  const plain = await agent(f, false);
  expect((await plain.refused('check_inbox_address', { name: 'dana-clinic' })).code).toBe(
    'trust_required',
  );
  await plain.client.close();
  const a = await agent(f);
  const { address, available } = await a.call<InboxAddressCheck>('check_inbox_address', {
    name: 'dana-clinic',
  });
  expect(available).toBe(true);
  const input = {
    registrationId: manifest.universalId,
    version: manifest.version,
    settings: { createPeople: 'never', address },
  };
  const { planDigest } = await a.call<{ planDigest: string }>('preview_extension', input);
  const { id } = await a.call<{ id: string }>('install_extension', {
    install: { ...input, planDigest, idempotencyKey: randomUUID() },
  });
  expect(await a.call('get_extension', { id })).toMatchObject({ settings: { address } });

  // Resend refused it: the agents choose another with their person, over MCP and REST.
  const refuse = () =>
    db.owner`update extension_installations set state='setup_failed',last_error='address_taken' where id=${id}`;
  const update = async (name: string) => {
    const [row] = await db.owner<{ settings_revision: number }[]>`
      select settings_revision from extension_installations where id=${id}`;
    const settings = { createPeople: 'never', address: `${name}@inbox.example.com` };
    return { expectedRevision: row?.settings_revision, settings };
  };
  await refuse();
  const untrusted = await agent(f, false);
  const second = await update('dana-clinic-two');
  expect((await untrusted.refused('change_extension', { id, update: second })).code).toBe(
    'trust_required',
  );
  await untrusted.client.close();
  // Connecting the same app again set its trust, so turn it back on.
  const trusted = await agent(f);
  expect(await trusted.call('change_extension', { id, update: second })).toMatchObject({
    settings: second.settings,
    lastError: null,
  });
  await refuse();
  const { token } = await cliAccess(f, true);
  const headers = {
    authorization: `Bearer ${token}`,
    'x-retainer-workspace': f.workspace.id,
    'content-type': 'application/json',
  };
  const third = await update('dana-clinic-three');
  const patched = await f.app.api.request(`${ORIGIN}/v1/extensions/${id}/settings`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify(third),
  });
  expect(patched.status).toBe(200);
  expect(await patched.json()).toMatchObject({ settings: third.settings });

  // The person's checks count together, whichever connection makes them.
  await db.owner`update resend_inbox_address_checks set count=30,
    window_start=date_trunc('minute',now())+interval '1 hour' where workspace_id=${f.workspace.id}`;
  const path = `${ORIGIN}/v1/extensions/resend-inbox/address?name=acme`;
  expect((await f.app.api.request(path, { headers })).status).toBe(429);
  const signedIn = { cookie: f.admin.cookie, 'x-retainer-workspace': f.workspace.id };
  expect((await f.app.api.request(path, { headers: signedIn })).status).toBe(429);
  expect((await trusted.refused('check_inbox_address', { name: 'acme' })).code).toBe(
    'rate_limited',
  );
  expect(
    await db.owner`select actor_id from resend_inbox_address_checks where workspace_id=${f.workspace.id}`,
  ).toEqual([{ actor_id: f.admin.userId }]);
  await trusted.client.close();
  await a.client.close();
});

it('gives a trusted CLI login the same extension decisions over REST', async () => {
  const manifest = extensionFixture({
    scopes: ['read', 'write'],
    bindings: [testCompanyBinding],
    execution: 'standalone',
  });
  const f = await fixture(new ExtensionCatalog([{ manifest, actorCeiling: 'integration' }]));
  const { token } = await cliAccess(f, true);
  const post = async (path: string, body: unknown = {}) => {
    const response = await f.app.api.request(`${ORIGIN}/v1/extensions${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-retainer-workspace': f.workspace.id,
        'content-type': 'application/json',
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const input = { registrationId: manifest.universalId, version: manifest.version, settings: {} };
  const preview = await post('/preview', input);
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  const installed = await post('', { ...input, planDigest: preview.body.planDigest });
  expect(installed.status, JSON.stringify(installed.body)).toBe(201);
  const disabled = await post(`/${installed.body.id}/disable`);
  expect(disabled, JSON.stringify(disabled)).toMatchObject({
    status: 200,
    body: { state: 'disabled' },
  });
  const enabled = await post(`/${installed.body.id}/enable`);
  expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);
});

it('decides a value waiting for review, as the person', async () => {
  const f = await fixture();
  const a = await agent(f);
  const claim = async (title: string) =>
    a.call<{ values?: unknown; pendingReview?: { assertionId: string }[] }>('upsert_record', {
      object: 'task',
      id: f.record,
      values: { title },
    });
  await claim('Agent wording');
  const [pending] = await db.owner<{ id: string }[]>`select id from field_assertions
    where record_id=${f.record} and status='pending_review'`;
  const assertion = pending?.id as string;
  expect(assertion).toBeTruthy();
  const plain = await chat(f).then(() => agent(f, false));
  expect(
    (await plain.refused('decide_review', { kind: 'value', id: assertion, decision: 'accept' }))
      .code,
  ).toBe('trust_required');
  await plain.client.close();
  const trusted = await agent(f);
  await trusted.call('decide_review', { kind: 'value', id: assertion, decision: 'accept' });
  const [record] = await db.owner<{ status: string; by: { type: string; via?: string } }[]>`
    select status,reviewed_by as by from field_assertions where id=${assertion}`;
  expect(record).toMatchObject({ status: 'superseded', by: { type: 'user', via: 'Claude' } });
  await trusted.client.close();
});

it('says whether the connection can act for its person', async () => {
  const f = await fixture();
  for (const trust of [true, false]) {
    const a = await agent(f, trust);
    const { canActForYourPerson } = await a.call<SchemaDescription>('describe_schema', {});
    expect(canActForYourPerson).toEqual(
      trust ? { allowed: true, role: 'admin' } : { allowed: false },
    );
    await a.client.close();
  }
});

it('emails the person once when their agent took something new live, and lists it on Home', async () => {
  const f = await fixture(undefined, true);
  await db.owner`update users set email_verified=true where id=${f.admin.userId}`;
  const a = await agent(f);
  const { requestId, planId } = await livePlan(f, a);
  const control = db.connect({ role: 'retainer_control' });
  const mails: { recipient: string; subject: string; body: string; link: string }[] = [];
  const deliver = () =>
    deliverMail(
      control,
      async (mail) => {
        if (mail.subject.includes('is live') && mail.recipient === f.admin.profile.email)
          mails.push(mail);
      },
      Date.now() + 10_000,
      ORIGIN,
    );
  await deliver();
  await deliver();
  expect(mails).toHaveLength(1);
  expect(mails[0]).toMatchObject({
    recipient: f.admin.profile.email,
    subject: `Retainer: ${reviewedVersion.name} is live in ${f.workspace.name}`,
    link: expect.stringContaining(`/automations/decide/${requestId}`),
  });
  expect(mails[0]?.body).toContain('Claude turned on');
  // An edit that adds no power is listed on Home, and sends nothing.
  const target = { kind: 'plan' as const, id: planId };
  const { revision } = await a.call<AutomationDetail>('get_automation', { target });
  const edit = await a.call('prepare_automation', {
    request: {
      intent: 'edit',
      target,
      component: { kind: 'plan' },
      expectedRevision: revision,
      candidate: { kind: 'shared', version: { ...reviewedVersion, goal: 'Say it better' } },
      idempotencyKey: randomUUID(),
    },
  });
  await settle(f);
  await deliver();
  expect(mails).toHaveLength(1);
  const { changes } = await a.call<AgentChanges>('list_agent_changes', {});
  expect(changes.map(({ id }) => id)).toEqual([edit.requestId, requestId]);
  expect(changes[1]).toMatchObject({ agent: 'Claude', live: true, undo: { id: requestId } });
  const browser = (await (
    await f.browser('/v1/automations/agent-changes', undefined, f.named.cookie)
  ).json()) as AgentChanges;
  expect(browser.changes).toEqual([]);
  await a.client.close();
});

it('lets a trusted CLI login rename a workspace and revoke a key, and never create one', async () => {
  const f = await fixture();
  const request = (token: string, method: string, path: string, body?: unknown) =>
    f.app.accounts.request(`${ORIGIN}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const error = async (response: Response) => ((await response.json()) as Answer).error;
  const path = `/account/workspaces/${f.workspace.id}`;
  await db.owner`insert into organization_members(organization_id,user_id,role)
    values(${f.org.id},${f.admin.userId},'owner') on conflict (organization_id,user_id) do update set role='owner'`;
  const plain = await cliAccess(f);
  expect((await error(await request(plain.token, 'PATCH', path, { name: 'No' }))).code).toBe(
    'elevation_required',
  );
  const { token } = await cliAccess(f, true);
  expect((await request(token, 'PATCH', path, { name: 'Renamed' })).status).toBe(200);
  const account = (await (await request(token, 'GET', '/account')).json()) as {
    canActForYou: boolean;
  };
  expect(account.canActForYou).toBe(true);
  expect(
    await error(await request(token, 'POST', `${path}/keys`, { name: 'Key', access: 'read' })),
  ).toMatchObject({
    code: 'person_required',
    details: { reason: 'access_outlives_agent', url: expect.stringContaining('/app/cli/approve/') },
  });
  expect(await error(await request(token, 'DELETE', path, { name: 'Renamed' }))).toMatchObject({
    code: 'person_required',
    details: { reason: 'permanent_deletion' },
  });
  // Someone else's role still takes a window: that is not on the trusted list.
  expect(
    (
      await error(
        await request(token, 'PUT', `${path}/members/${f.named.userId}`, { role: 'viewer' }),
      )
    ).code,
  ).toBe('elevation_required');
});
