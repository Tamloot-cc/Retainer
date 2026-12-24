import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { BrowserContext, Locator, Page, TestInfo } from '@playwright/test';
import type {
  AutomationDetail,
  AutomationStatus,
  JobDraftReference,
  JobDraftReview,
  JobPlanVersionInput,
} from '@retainer/shared';
import { voiceAgentDefinition } from '@retainer/shared';
import { assignCustomerNumber } from '../src/operator/customer-numbers.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../src/workspaces/organizations.js';
import { createWorkspace } from '../src/workspaces/workspaces.js';
import { expect, test } from './accounts-fixtures.js';
import { captureSimple, selectViewLevel } from './helpers.js';
import { captureState } from './state-audit-capture.js';

test.use({ withMicrosoft: false, jobsAuthoring: true, phoneFixture: true });

const profile = { name: 'Maya Chen', email: 'maya@example.test', sub: 'cedar-clinic-owner' };
const version = {
  name: 'Review next week’s appointments',
  goal: 'Check the patient handoff.',
  completionCriteria: 'The handoff has been checked.',
  source: `export async function main(): Promise<JobReport> {
    return { ending: { kind: 'finish', outcome: 'Checked' }, notes: {}, log: '', changed: false };
  }`,
  inputSchema: { type: 'object', additionalProperties: false },
  grantCeiling: { records: [], tools: [], model: false },
  limits: { maxRuns: 2, maxDays: 3, maxSends: 0 },
  intentSteps: {},
} satisfies JobPlanVersionInput;

test('uses the workspace views with populated data on desktop, phone and in Hebrew', async ({
  accounts,
  context,
  browser,
  page,
}, info) => {
  await accounts.signIn(context, profile);
  const db = accounts.owner;
  const organization = await createOrganization(db, { name: 'Cedar Clinic' });
  await setOrganizationMember(db, {
    organization: organization.id,
    email: profile.email,
    role: 'owner',
  });
  const { id: workspace } = await createWorkspace(db, {
    organization: organization.id,
    name: 'Cedar Clinic',
    slug: 'cedar-clinic',
    template: 'clinic',
  });
  const [person] = await db<{ id: string }[]>`select id from users where email=${profile.email}`;
  const objects = await db<{ id: string; name_singular: string; universal_id: string }[]>`
    select id,name_singular,universal_id from object_types where workspace_id=${workspace}`;
  const appointmentId = objects.find(({ name_singular }) => name_singular === 'appointment')?.id;
  const contactId = objects.find(({ name_singular }) => name_singular === 'patient')?.id;
  const callEvent = objects.find(({ name_singular }) => name_singular === 'conversation');
  if (!person || !appointmentId || !contactId || !callEvent)
    throw new Error('Missing workspace fixtures');
  const actor = db.json({ type: 'user', id: person.id });
  const authority = db.json({
    ...version.grantCeiling,
    principalUserId: person.id,
    questionRecipientUserId: person.id,
    trigger: false,
    scopes: ['read', 'write'],
    accounts: [],
  });
  const app = `${accounts.url}/app/w/cedar-clinic`;
  const headers = {
    origin: accounts.url,
    'x-retainer-client': 'web',
    'x-retainer-workspace': workspace,
  };
  const prepared = await context.request.post(`${accounts.url}/v1/automations/prepare`, {
    headers,
    data: {
      intent: 'create',
      idempotencyKey: randomUUID(),
      candidate: { kind: 'one_off', version, input: {} },
    },
  });
  expect(prepared.ok(), await prepared.text()).toBe(true);
  const setup = (await prepared.json()) as AutomationStatus;
  const referral = await context.request.post(`${accounts.url}/v1/automations/prepare`, {
    headers,
    data: {
      intent: 'create',
      idempotencyKey: randomUUID(),
      candidate: {
        kind: 'shared',
        version: {
          ...version,
          name: 'Referral intake',
          grantCeiling: { ...version.grantCeiling, model: true },
        },
      },
    },
  });
  expect(referral.ok(), await referral.text()).toBe(true);
  const referralSetup = (await referral.json()) as AutomationStatus;
  await accounts.checkJobDrafts(workspace);

  async function plan(
    name: string,
    description: string,
    status = 'active',
    recordAction = false,
    kind = 'shared',
  ) {
    const id = randomUUID();
    const revision = randomUUID();
    await db`insert into job_plans(id,workspace_id,kind,owner_user_id,created_by,created_at)
      values (${id},${workspace},${kind},${kind === 'one_off' ? (person?.id ?? null) : null},${actor},'2026-11-24')`;
    await db`insert into job_plan_versions(id,workspace_id,plan_id,number,name,description,goal,
      completion_criteria,source,source_digest,sdk_version,input_schema,intent_steps,grant_ceiling,limits,created_by,record_action,
      approved_at,approved_by)
      values (${revision},${workspace},${id},1,${name},${description},${version.goal},${version.completionCriteria},
        ${version.source},'fixture','2',${db.json(version.inputSchema)},'{}',${db.json(version.grantCeiling)},
        ${db.json(version.limits)},${actor},${recordAction ? db.json({ objectTypeId: appointmentId ?? '', label: 'Send reminder' }) : null},
        now(),${actor})`;
    await db`update job_plans set status=${status},active_version_id=${revision} where id=${id}`;
    return { id, revision, kind };
  }

  async function job(
    parent: Awaited<ReturnType<typeof plan>>,
    state: 'waiting' | 'failing' | 'done',
  ) {
    const id = randomUUID();
    await db`insert into jobs(id,workspace_id,plan_id,plan_kind,version_id,key_mode,input,state,
      authority,started_by,expires_at,limits,ended_at,state_reason,failing_since)
      values (${id},${workspace},${parent.id},${parent.kind},${parent.revision},'occurrence','{}',${state === 'failing' ? 'waiting' : state},
        ${authority},${actor},now()+interval '1 day',${db.json(version.limits)},case when ${state}='done' then now() end,
        ${state === 'failing' ? 'run_failed' : null},case when ${state}='failing' then now() end)`;
    return id;
  }

  const voice = randomUUID();
  const voiceVersion = randomUUID();
  await db`insert into voice_agents(id,workspace_id,name,created_at)
    values (${voice},${workspace},'Reception · קבלה','2026-11-20')`;
  await db`insert into voice_agent_versions(id,workspace_id,agent_id,definition,published_by)
    values (${voiceVersion},${workspace},${voice},${db.json(
      voiceAgentDefinition.parse({
        name: 'Reception · קבלה',
        language: 'English',
        instructions: 'Answer questions about the clinic.',
        event: callEvent.universal_id,
        voice: { greeting: 'Hello, this is Cedar Clinic.' },
      }),
    )},${actor})`;
  await db`update voice_agents set active_version_id=${voiceVersion} where id=${voice}`;
  await assignCustomerNumber(db, {
    number: '+12025550165',
    workspace,
    confirmWorkspace: workspace,
    agent: voice,
    providerId: `PN${'b'.repeat(32)}`,
  });
  const [line] = await db<
    { id: string }[]
  >`select id from voice_agent_lines where agent_id=${voice}`;
  if (!line) throw new Error('Missing reception line');
  await db`insert into customer_conversations(workspace_id,agent_id,version_id,line_id,channel,status,
      admission_expires_at,deadline,model,started_at,ended_at)
    values (${workspace},${voice},${voiceVersion},${line.id},'voice','ended',now(),now(),'{}','2026-12-12T10:00Z','2026-12-12T10:03Z')`;
  const followUp = await plan(
    'Patient follow-up · מעקב',
    'Check for a booking the following morning.',
  );
  const agentStep = { scope: 'batch', operation: 'agent.turn' };
  const modelStep = { scope: 'job', operation: 'model.generate' };
  await db`update job_plan_versions set intent_steps=${db.json({ turn: agentStep })},grant_ceiling=${db.json({ ...version.grantCeiling, model: true })} where id=${followUp.revision}`;
  await db`insert into job_triggers(workspace_id,plan_id,status,mode,source_kind,source_spec,key_mode,created_by)
    values (${workspace},${followUp.id},'enabled','start','inbound_call',
      ${db.json({
        kind: 'inbound_call',
        agentId: voice,
        voiceVersionId: voiceVersion,
        lineId: line.id,
        objectTypeId: callEvent.id,
        focus: { objectTypeId: contactId },
      })},'record',${actor})`;
  const waiting = await job(followUp, 'waiting');
  await db`insert into job_runs (workspace_id,job_id,number,state,retry_until,available_at,claimed_at,finished_at,notes_at_claim)
    values (${workspace},${waiting},1,'settled',now(),now(),'2026-12-12T10:03Z','2026-12-12T10:04Z','{}')`;
  const appointmentReminder = await plan(
    'תזכורת לתור · Appointment reminder',
    'Send a reminder when a teammate starts it from an appointment.',
    'active',
    true,
  );
  const [number] = await db<
    { id: string }[]
  >`select id from customer_numbers where workspace_id=${workspace}`;
  if (!number) throw new Error('Missing clinic number');
  const callGrant = { ...version.grantCeiling, calls: { agentId: voice, numberId: number.id } };
  await db`update job_plan_versions set grant_ceiling=${db.json(callGrant)} where id=${appointmentReminder.revision}`;
  const recordActions = await context.request.get(
    `${accounts.url}/v1/job-record-actions?objectTypeId=${appointmentId}`,
    { headers },
  );
  expect(await recordActions.json()).toMatchObject({
    items: [{ planId: appointmentReminder.id, label: 'Send reminder' }],
  });
  const digest = await plan('Morning intake digest', 'Summarize yesterday’s appointment requests.');
  await db`update job_plan_versions set intent_steps=${db.json({ turn: agentStep, summarize: modelStep })},grant_ceiling=${db.json({ ...version.grantCeiling, model: true })} where id=${digest.revision}`;
  await db`insert into job_triggers(workspace_id,plan_id,status,mode,source_kind,source_spec,key_mode,created_by,next_tick_at)
    values (${workspace},${digest.id},'enabled','start','schedule','{"kind":"schedule","cron":"0 9 * * 1-5"}','occurrence',${actor},now()+interval '1 day')`;
  const failed = await plan(
    'Insurance details · בדיקת ביטוח',
    'Check that the insurance details are complete.',
    'paused',
  );
  await db`update job_plans set paused_reason='failures' where id=${failed.id}`;
  await db`update job_plan_versions set grant_ceiling=${db.json(callGrant)} where id=${failed.revision}`;
  for (let i = 0; i < 5; i++) {
    const id = await job(failed, 'waiting');
    await db`insert into job_questions (workspace_id,job_id,recipient_user_id,question)
      values (${workspace},${id},${person.id},'Which coverage option?')`;
  }
  for (let i = 0; i < 30; i++) await job(failed, 'failing');
  await plan(
    'New patient welcome',
    'Send a welcome note when a new patient is registered.',
    'paused',
  );
  const phoneJob = await job(
    await plan(
      'December handoff · מסירה חד־פעמית',
      'Check follow-up notes.',
      'archived',
      false,
      'one_off',
    ),
    'done',
  );
  await db`update jobs set authority=authority||${db.json({ calls: callGrant.calls })} where id=${phoneJob}`;
  await job(digest, 'done');

  const list = page.getByRole('list', { name: 'Automations' });
  const needs = page.getByRole('list', { name: 'Needs attention' });
  const status = page.getByRole('button', { name: /^Status / });
  const group = (name: string) =>
    needs.getByRole('listitem').filter({ has: page.getByRole('heading', { name }) });
  async function operateSimple(screen: Page, phone = false) {
    const size = phone ? 'phone' : 'desktop';
    const activate = (locator: Locator) => (phone ? locator.tap() : locator.click());
    await screen.goto(`${app}/automations`);
    if (phone) await activate(screen.getByRole('button', { name: 'Open navigation' }));
    await activate(screen.getByRole('button', { name: /^Account: / }));
    await activate(screen.getByRole('menuitemradio', { name: 'Simple', exact: true }));
    await screen.keyboard.press('Escape');
    if (phone) {
      const close = screen.getByRole('button', { name: 'Close navigation' });
      if (await close.isVisible()) await activate(close);
    }
    await expect(screen.getByRole('link', { name: 'New automation', exact: true })).toBeVisible();
    const simpleReminder = screen
      .getByRole('list', { name: 'Automations' })
      .getByRole('listitem')
      .filter({ hasText: 'Appointment reminder' });
    await expect(simpleReminder).toContainText(
      'Send a reminder when a teammate starts it from an appointment.',
    );
    await expect(simpleReminder).toContainText('On');
    await expect(simpleReminder).toContainText('No activity yet');
    await expect(simpleReminder.getByRole('link', { name: 'View activity' })).toBeVisible();
    await expect(simpleReminder.getByText('Phone', { exact: true })).toHaveCount(0);
    const simpleInsurance = screen
      .getByRole('list', { name: 'Needs attention' })
      .getByRole('listitem')
      .filter({ has: screen.getByRole('heading', { name: 'Insurance details · בדיקת ביטוח' }) });
    await expect(simpleInsurance.getByText('Paused after five jobs failed')).toBeVisible();
    await captureSimple(screen, 'simple-automations', size);
    if (!phone) await captureLocalization(screen, 'simple-en', info);
    await activate(simpleInsurance.getByRole('link', { name: 'See what failed' }));
    await expect(screen.getByText('Five jobs failed in a row, so it paused itself')).toBeVisible();
    await expect(
      screen
        .getByRole('navigation', { name: 'Breadcrumb' })
        .getByRole('link', { name: 'Automations' }),
    ).toBeVisible();
    await expect(screen.getByRole('button', { name: 'Fix with agent' })).toBeVisible();
    await expect(screen.getByRole('button', { name: 'How it works' })).toHaveCount(0);
    await captureSimple(screen, 'simple-automation-failure', size);
    await screen.goto(`${app}/voice-agents/${voice}`);
    const simpleFollowUp = screen.getByRole('region', { name: 'After each call' });
    await expect(
      simpleFollowUp.getByRole('link', { name: 'Patient follow-up · מעקב' }),
    ).toBeVisible();
    await activate(simpleFollowUp.getByRole('button', { name: 'Pause follow-up' }));
    const effect = screen.getByRole('dialog', { name: 'Pause follow-up?' });
    await expect(effect).toContainText('continues answering calls');
    await activate(effect.getByRole('button', { name: 'Pause follow-up', exact: true }));
    await expect
      .poll(async () => (await db`select status from job_plans where id=${followUp.id}`)[0]?.status)
      .toBe('paused');
    expect(
      (await db`select pause_reason from voice_agents where id=${voice}`)[0]?.pause_reason,
    ).toBeNull();
    await expect(screen.getByText('Answering', { exact: true })).toBeVisible();
    await expect(simpleFollowUp.getByRole('button', { name: 'Resume follow-up' })).toBeVisible();
    await captureSimple(screen, 'simple-paused-follow-up', size);
    await activate(screen.getByRole('button', { name: 'Undo', exact: true }));
    await expect
      .poll(async () => (await db`select status from job_plans where id=${followUp.id}`)[0]?.status)
      .toBe('active');
  }
  await operateSimple(page);
  const mobile = await browser.newContext({
    locale: 'en-US',
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    await accounts.signIn(mobile, profile);
    await operateSimple(await mobile.newPage(), true);
  } finally {
    await mobile.close();
  }
  await selectViewLevel(page, 'Standard');
  await page.goto(`${app}/automations`);
  await expect(page.getByRole('heading', { name: /Needs attention\s*2/ })).toBeVisible();
  await expect(status).toHaveText(/Status:\s*Active/);
  await expect(list.getByRole('link', { name: 'Review changes' })).toHaveCount(0);
  const reception = list.getByRole('listitem').filter({
    has: page.getByRole('link', { name: 'Reception · קבלה' }),
  });
  await expect(reception.locator(':scope > div').first()).toContainText('Phone');
  await expect(reception.locator(':scope > div').first()).not.toContainText('Agent');
  await expect(reception).toContainText('Agent');
  await expect(reception).toContainText('Dec 12');
  const nested = list.getByRole('link', { name: 'Patient follow-up · מעקב' });
  await expect(reception).toContainText(/After the call:\s*Patient follow-up · מעקב/);
  const reminder = list.getByRole('link', { name: /Appointment reminder/ });
  await expect(
    list.getByRole('listitem').filter({
      has: page.getByRole('link', { name: /Appointment reminder/ }),
    }),
  ).toContainText(/From a record · Appointment/);
  const reminderRow = list
    .getByRole('listitem')
    .filter({ has: page.getByRole('link', { name: /Appointment reminder/ }) });
  await expect(reminderRow).toContainText('Phone');
  await expect(reminderRow.locator(':scope > div').first()).toHaveCSS('display', 'grid');
  await expect(reminderRow).not.toContainText('LLM');
  const digestRow = list.getByRole('listitem').filter({ hasText: 'Morning intake digest' });
  await expect(digestRow).toContainText('Agent');
  await expect(digestRow).toContainText('LLM');
  await expect(digestRow).not.toContainText('Phone');
  const manualRow = list
    .getByRole('listitem')
    .filter({ hasText: 'Review next week’s appointments' });
  await expect(manualRow).not.toContainText(/Phone|Agent|LLM/);
  await captureState(page, 'list-active');
  await captureLocalization(page, 'standard-en', info);
  await captureMobileList(page, 'list-active-mobile', 'Automations');

  const insurance = group('Insurance details · בדיקת ביטוח');
  await expect(insurance.getByText('Phone', { exact: true })).toBeVisible();
  await expect(insurance.getByText('Paused after five jobs failed')).toBeVisible();
  await expect(insurance.getByRole('link', { name: 'See what failed' })).toBeVisible();
  await expect(insurance.getByText('30 jobs have errors')).toBeVisible();
  await expect(insurance.getByText('5 jobs have questions for you')).toBeVisible();
  const draft = group('Referral intake');
  await expect(draft).toHaveCount(1);
  await expect(draft.getByText('Draft to review')).toBeVisible();
  await expect(draft.getByRole('link', { name: 'Review draft' })).toHaveAttribute(
    'href',
    new RegExp(`/automations/decide/${referralSetup.requestId}$`),
  );
  await captureState(page, 'list-attention');
  await page.goto(`${accounts.url}${setup.statusPath}`);
  await expect(page.getByRole('region', { name: 'Automation change applied' })).toContainText('On');
  await expect(page.getByRole('button', { name: 'Undo' })).toBeVisible();
  await captureState(page, 'one-off-auto-start');
  await page.goto(`${app}/automations?filter=setups`);
  await expect(page.getByRole('heading', { name: /Needs attention\s*2/ })).toBeVisible();
  await expect(status).toHaveText(/Status:\s*Active/);

  await status.click();
  await page.getByRole('option', { name: 'Completed' }).click();
  await expect(page).toHaveURL(/filter=completed/);
  await expect(list.getByRole('listitem').filter({ hasText: 'December handoff' })).toContainText(
    'Done',
  );
  await expect(list.getByRole('listitem').filter({ hasText: 'December handoff' })).toContainText(
    'Phone',
  );
  await expect(
    list.getByRole('listitem').filter({ hasText: 'Morning intake digest' }),
  ).toContainText('Done');
  await captureState(page, 'list-completed');
  await status.click();
  await page.getByRole('option', { name: 'Archived' }).click();
  await expect(list.getByRole('listitem').filter({ hasText: 'December handoff' })).toContainText(
    'Archived',
  );
  await expect(list.getByText('Done', { exact: true })).toHaveCount(0);
  await status.click();
  await page.getByRole('option', { name: 'Paused' }).click();
  await expect(list.getByRole('listitem').filter({ hasText: 'New patient welcome' })).toContainText(
    'Paused',
  );

  await page.route('**/v1/automations?**', (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('view') !== 'attention') url.searchParams.set('limit', '2');
    return route.continue({ url: url.href });
  });
  await status.click();
  await page.getByRole('option', { name: 'Active' }).click();
  await expect(page).not.toHaveURL(/filter=/);
  await page.reload();
  const more = page.getByRole('button', { name: 'More automations' });
  await expect(more).toBeVisible();
  await more.click();
  await expect(more).toHaveCount(0);
  await expect(list.locator(':scope > li')).toHaveCount(4);
  await page.getByRole('searchbox', { name: 'Search automations' }).fill('Patient follow-up');
  await expect(nested).toBeVisible();
  await expect(reminder).toHaveCount(0);

  const rtl = await browser.newContext({
    locale: 'he-IL',
    viewport: { width: 390, height: 844 },
    hasTouch: true,
  });
  try {
    await accounts.signIn(rtl, profile);
    await checkHebrew(rtl, app, info);
  } finally {
    await rtl.close();
  }

  const editorProfile = { name: 'Ren Park', email: 'ren@example.test', sub: 'cedar-clinic-editor' };
  const editor = await browser.newContext();
  try {
    await accounts.signIn(editor, editorProfile);
    await setOrganizationMember(db, {
      organization: organization.id,
      email: editorProfile.email,
      role: 'member',
    });
    await setWorkspaceMember(db, { workspace, email: editorProfile.email, role: 'editor' });
    const [member] = await db<
      { id: string }[]
    >`select id from users where email=${editorProfile.email}`;
    if (!member) throw new Error('Missing account owner');
    const proposal = randomUUID();
    await db`insert into voice_agent_proposals(id,workspace_id,agent_id,base_version_id,definition,proposed_by)
      select ${proposal},workspace_id,agent_id,id,definition,${db.json({ type: 'user', id: member.id })}
      from voice_agent_versions where id=${voiceVersion}`;
    const prepared = await context.request.post(`${accounts.url}/v1/job-drafts`, {
      headers: { ...headers, 'idempotency-key': randomUUID() },
      data: {
        kind: 'shared',
        target: { planId: followUp.id, expectedActiveVersionId: followUp.revision },
        version: {
          ...version,
          name: 'Revised patient follow-up',
          grantCeiling: { ...version.grantCeiling, triggerMember: { userId: member.id } },
        },
      },
    });
    expect(prepared.ok(), await prepared.text()).toBe(true);
    const draft = (await prepared.json()) as JobDraftReference;
    await accounts.checkJobDrafts(workspace);
    const requested = await context.request.post(
      `${accounts.url}/v1/job-drafts/${draft.draftId}/access`,
      {
        headers,
        data: { action: 'request' },
      },
    );
    expect(requested.ok(), await requested.text()).toBe(true);

    const ownerQueue = await editor.newPage();
    const queueUrl = `${app}/automations`;
    await ownerQueue.goto(queueUrl);
    await selectViewLevel(ownerQueue, 'Simple');
    const reception = ownerQueue
      .getByRole('list', { name: 'Needs attention' })
      .getByRole('listitem')
      .filter({ has: ownerQueue.getByRole('heading', { name: 'Reception · קבלה' }) });
    await expect(reception).toHaveCount(1);
    await expect(reception.getByText('Voice changes to approve')).toBeVisible();
    expect(
      (await db`select active_version_id from voice_agents where id=${voice}`)[0]
        ?.active_version_id,
    ).toBe(voiceVersion);
    await expect(reception.getByRole('link', { name: 'Review changes' })).toHaveAttribute(
      'href',
      new RegExp(`proposal=${proposal}$`),
    );
    await captureState(ownerQueue, 'list-concurrent-reviews');
    await reception.getByRole('link', { name: 'Review access' }).click();
    await expect(ownerQueue).toHaveURL(
      new RegExp(`/automations/decide/${draft.draftId}\\?kind=job$`),
    );
    const allow = ownerQueue.getByRole('button', { name: 'Allow', exact: true });
    await expect(allow).toBeVisible();
    await allow.click();
    await expect(allow).toHaveCount(0);
    await ownerQueue.goto(queueUrl);
    await expect(reception.getByRole('link', { name: 'Review changes' })).toBeVisible();
    await expect(reception.getByRole('link', { name: 'Review access' })).toHaveCount(0);
  } finally {
    await editor.close();
  }
});

test('pauses directly, reports blocked controls and undoes the applied change', async ({
  accounts,
  context,
  page,
}) => {
  await accounts.signIn(context, profile);
  const organization = await createOrganization(accounts.owner, { name: 'Control reviews' });
  await setOrganizationMember(accounts.owner, {
    organization: organization.id,
    email: profile.email,
    role: 'owner',
  });
  const { id: workspace } = await createWorkspace(accounts.owner, {
    organization: organization.id,
    name: 'Control reviews',
    slug: 'control-reviews',
    template: 'starter',
  });
  async function request<T>(path: string, data?: unknown): Promise<T> {
    const response = await context.request.fetch(`${accounts.url}/v1${path}`, {
      headers: {
        origin: accounts.url,
        'x-retainer-client': 'web',
        'x-retainer-workspace': workspace,
        ...(data !== undefined && { 'idempotency-key': randomUUID() }),
      },
      ...(data !== undefined && { method: 'POST', data }),
    });
    expect(response.ok(), await response.text()).toBe(true);
    return response.json() as Promise<T>;
  }
  const draft = await request<JobDraftReference>('/job-drafts', { kind: 'shared', version });
  await accounts.checkJobDrafts(workspace);
  await request(`/job-drafts/${draft.draftId}/approve`, {});
  const target = { kind: 'plan', id: draft.planId };
  const planPath = `/automations/plan/${draft.planId}`;
  async function preparePause() {
    const plan = await request<AutomationDetail>(planPath);
    return request<AutomationStatus>('/automations/changes', {
      target,
      component: { kind: 'plan' },
      action: 'pause',
      expectedRevision: plan.revision,
      idempotencyKey: randomUUID(),
    });
  }
  const first = await preparePause();
  expect(first).toMatchObject({ applied: true, change: { state: 'applied' } });
  const blocked = await preparePause();
  expect(blocked.change?.state).toBe('blocked');
  await page.goto(`${accounts.url}${first.statusPath}`);
  await expect(page.getByText('Applied', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByText('Undone', { exact: true })).toBeVisible();
  const active = await request<{ items: { ref: { id: string } }[] }>('/automations?view=active');
  expect(active.items).toMatchObject([{ ref: { id: draft.planId } }]);
});

test('confirms stopping every live job, and asks which start rules a restore turns on', async ({
  accounts,
  context,
  page,
}) => {
  await accounts.signIn(context, profile);
  const organization = await createOrganization(accounts.owner, { name: 'Cedar Clinic' });
  await setOrganizationMember(accounts.owner, {
    organization: organization.id,
    email: profile.email,
    role: 'owner',
  });
  const { id: workspace } = await createWorkspace(accounts.owner, {
    organization: organization.id,
    name: 'Cedar Clinic',
    slug: 'cedar-clinic',
    template: 'starter',
  });
  async function request<T>(path: string, data?: unknown): Promise<T> {
    const response = await context.request.fetch(`${accounts.url}/v1${path}`, {
      headers: {
        origin: accounts.url,
        'x-retainer-client': 'web',
        'x-retainer-workspace': workspace,
        ...(data !== undefined && { 'idempotency-key': randomUUID() }),
      },
      ...(data !== undefined && { method: 'POST', data }),
    });
    expect(response.ok(), await response.text()).toBe(true);
    return response.json() as Promise<T>;
  }
  const [row] = await accounts.owner<{ task: string; member: string }[]>`
    select o.id as task,u.id as member from object_types o, users u
    where o.workspace_id=${workspace} and o.name_singular='task' and u.email=${profile.email}`;
  if (!row) throw new Error('Missing clinic fixture');
  const draft = await request<JobDraftReference>('/job-drafts', {
    kind: 'shared',
    version: {
      ...version,
      recordAction: { objectTypeId: row.task, label: 'Check the handoff' },
      grantCeiling: { ...version.grantCeiling, triggerMember: { userId: row.member } },
    },
    triggers: [{ mode: 'start', source: { kind: 'schedule', cron: '0 9 * * 1' } }],
  });
  await accounts.checkJobDrafts(workspace);
  const { version: reviewed } = await request<JobDraftReview>(
    `/job-drafts/${draft.draftId}/review`,
  );
  // Right-to-left as Hebrew readers see it; the labels on these screens are English.
  const inBothDirections = async (
    shot: string,
    check: (start: 'left' | 'right') => Promise<void>,
  ) => {
    for (const dir of ['ltr', 'rtl'] as const) {
      await page.evaluate(`document.documentElement.dir = '${dir}'`);
      await check(dir === 'ltr' ? 'left' : 'right');
      expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
      const directory = process.env.RETAINER_STATE_AUDIT_SCREENSHOTS;
      if (directory) await page.screenshot({ path: `${directory}/${shot}-${dir}.png` });
    }
    await page.evaluate("document.documentElement.dir = 'ltr'");
  };
  const box = async (locator: Locator) => {
    const found = await locator.boundingBox();
    if (!found) throw new Error('Not on screen');
    const { x, y, width, height } = found;
    return { left: x, right: x + width, top: y, bottom: y + height, height };
  };
  const phone = { width: 390, height: 844 };
  const desktop = page.viewportSize() ?? { width: 1280, height: 900 };

  // A decision's rows stack on a phone and sit side by side from there up.
  await page.goto(`${accounts.url}/app/w/cedar-clinic/jobs/drafts/${draft.draftId}`);
  const label = page.locator('dl dt').first();
  const value = page.locator('dl dd').first();
  await expect(label).toBeVisible();
  expect((await box(value)).top).toBeLessThan((await box(label)).bottom);
  await page.setViewportSize(phone);
  await inBothDirections('decision-rows-phone', async (start) => {
    expect((await box(value)).top).toBeGreaterThanOrEqual((await box(label)).bottom);
    expect((await box(value))[start]).toBeCloseTo((await box(label))[start], 0);
  });
  await page.setViewportSize(desktop);

  await request(`/job-drafts/${draft.draftId}/publish`, {
    allowAccess: reviewed.consent?.bindingDigest,
  });

  // So does turning off a start rule, with a full touch target.
  await page.goto(`${accounts.url}/app/w/cedar-clinic/jobs/plans/${draft.planId}?tab=how`);
  const turnOff = page.getByRole('button', { name: 'Turn off', exact: true });
  const ruleTitle = page.getByText('Every Mon at 9:00', { exact: true });
  await expect(turnOff).toBeVisible();
  expect((await box(turnOff)).top).toBeLessThan((await box(ruleTitle)).bottom);
  await page.setViewportSize(phone);
  await inBothDirections('turn-off-phone', async (start) => {
    await expect
      .poll(async () => (await box(turnOff)).top - (await box(ruleTitle)).bottom)
      .toBeGreaterThanOrEqual(0);
    const button = await box(turnOff);
    expect(button[start]).toBeCloseTo((await box(ruleTitle))[start], 0);
    expect(button.height).toBeGreaterThanOrEqual(44);
  });
  await page.setViewportSize(desktop);
  const recordIds: string[] = [];
  for (const title of ['Call Dana', 'Call Noa']) {
    const { record } = await request<{ record: { id: string } }>('/objects/task/records', {
      values: { title },
    });
    recordIds.push(record.id);
  }
  const target = { kind: 'plan', id: draft.planId };
  const { revision } = await request<AutomationDetail>(`/automations/plan/${draft.planId}`);
  await request('/automations/prepare', {
    intent: 'start',
    target,
    expectedRevision: revision,
    idempotencyKey: 'start the handoff',
    candidate: { expectedVersionId: draft.versionId, recordIds, input: {} },
  });

  await page.goto(`${accounts.url}/app/w/cedar-clinic/jobs/plans/${draft.planId}`);
  const live = () => accounts.owner`select id from jobs where plan_id=${draft.planId}
    and state in ('running','waiting','needs_you')`;
  const more = page.getByRole('button', { name: 'More plan actions' });
  await more.click();
  await page.getByRole('menuitem', { name: /^Stop all 2 / }).click();
  const confirm = page.getByRole('dialog', { name: /^Stop all 2 / });
  await expect(confirm).toBeVisible();
  expect(await live()).toHaveLength(2);
  await captureState(page, 'stop-all-confirm');
  await confirm.getByRole('button', { name: /^Stop all 2 / }).click();
  await expect(page.getByText(/^2 .* stopped$/)).toBeVisible();
  expect(await live()).toHaveLength(0);

  // An archive with no record of its rules, as one made before they were recorded.
  await more.click();
  await page.getByRole('menuitem', { name: 'Archive', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Restore', exact: true })).toBeVisible();
  await accounts.owner`update automation_requests set undo=null
    where workspace_id=${workspace} and control->'scope'->>'action'='archive'`;
  await page.reload();
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  const rules = page.getByRole('group', { name: 'Start rules to turn on' });
  const rule = rules.getByRole('checkbox', { name: /9:00/ });
  await expect(rule).not.toBeChecked();
  await captureState(page, 'restore-rules');
  await rule.check();
  await page
    .getByRole('region', { name: 'Restore' })
    .getByRole('button', { name: 'Restore', exact: true })
    .click();
  await expect
    .poll(
      () => accounts.owner`select p.status,t.status as rule from job_plans p
        join job_triggers t on t.plan_id=p.id where p.id=${draft.planId}
        order by t.created_at desc limit 1`,
    )
    .toEqual([{ status: 'active', rule: 'enabled' }]);
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
});

async function captureMobileList(page: Page, state: string, label: string) {
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('Missing test viewport');
  await page.setViewportSize({ width: 390, height: 844 });
  const list = page.getByRole('list', { name: label });
  const firstRow = list.locator(':scope > li > div').first();
  await expect(firstRow).toHaveCSS('display', 'flex');
  expect(await page.evaluate('document.documentElement.scrollWidth <= innerWidth')).toBe(true);
  if (process.env.RETAINER_STATE_AUDIT_SCREENSHOTS)
    await page.getByRole('region', { name: label, exact: true }).screenshot({
      path: join(process.env.RETAINER_STATE_AUDIT_SCREENSHOTS, `${state}.png`),
      animations: 'disabled',
    });
  await page.setViewportSize(viewport);
}

async function captureLocalization(page: Page, state: string, info: TestInfo) {
  const original = page.viewportSize();
  for (const width of [1440, 320]) {
    await page.setViewportSize({ width, height: 850 });
    await expect
      .poll(() => page.evaluate('document.documentElement.scrollWidth <= innerWidth'))
      .toBe(true);
    await page.screenshot({
      path: info.outputPath(`automation-${state}-${width}.png`),
      animations: 'disabled',
    });
  }
  if (original) await page.setViewportSize(original);
}

async function checkHebrew(context: BrowserContext, app: string, info: TestInfo) {
  const page = await context.newPage();
  await page.goto(`${app}/automations`);
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  const title = page.getByRole('heading', { name: 'אוטומציות' });
  await expect(title).toBeVisible();
  await expect(page.getByRole('link', { name: /Appointment reminder/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: /דרוש טיפול\s*2/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /^מצב / })).toHaveText(/מצב:\s*פעילות/);
  const reminder = page
    .getByRole('list', { name: 'אוטומציות' })
    .getByRole('listitem')
    .filter({ hasText: 'Appointment reminder' });
  await expect(reminder.getByText('טלפון', { exact: true })).toBeVisible();
  await expect(reminder.getByText('טלפון', { exact: true })).toHaveCSS('position', 'static');
  const digest = page
    .getByRole('list', { name: 'אוטומציות' })
    .getByRole('listitem')
    .filter({ hasText: 'Morning intake digest' });
  await expect(digest.getByText('סוכן', { exact: true })).toBeVisible();
  await expect(digest.getByText('LLM', { exact: true })).toBeVisible();
  await captureState(page, 'list-active-hebrew');
  await captureMobileList(page, 'list-active-hebrew-mobile', 'אוטומציות');
  await expect(page.getByText('הטיוטה בבדיקה')).toHaveCount(0);
  await expect(page.getByText('סקירת התחלה', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /Review next week’s appointments/ })).toBeVisible();
  await captureState(page, 'list-attention-hebrew');
  await captureLocalization(page, 'standard-he', info);
  await page.getByRole('button', { name: 'פתיחת הניווט' }).click();
  await page.getByRole('button', { name: /^חשבון: / }).click();
  await page.getByRole('menuitemradio', { name: 'פשוטה', exact: true }).click();
  await page.keyboard.press('Escape');
  const close = page.getByRole('button', { name: 'סגירת הניווט' });
  if (await close.isVisible()) await close.click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'he');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.getByRole('link', { name: 'אוטומציה חדשה', exact: true })).toBeVisible();
  await expect(reminder.getByText('פעיל', { exact: true })).toBeVisible();
  await expect(reminder.getByText('אין עדיין פעילות')).toBeVisible();
  await expect(reminder.getByRole('link', { name: 'צפייה בפעילות' })).toBeVisible();
  await expect(reminder.getByText('טלפון', { exact: true })).toHaveCount(0);
  await captureLocalization(page, 'simple-he', info);
  await page.getByRole('button', { name: 'פתיחת הניווט' }).click();
  await page.getByRole('button', { name: /^חשבון: / }).click();
  await page.getByRole('menuitemradio', { name: 'רגילה', exact: true }).click();
  await page.keyboard.press('Escape');
  if (await close.isVisible()) await close.click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'he');
  await expect(reminder.getByText('טלפון', { exact: true })).toBeVisible();
}
