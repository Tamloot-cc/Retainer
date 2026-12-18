import { randomUUID } from 'node:crypto';
import type { BrowserContext } from '@playwright/test';
import type {
  AutomationDetail,
  AutomationStatus,
  JobDraftReference,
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
}) => {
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
  const authority = db.json({ ...version.grantCeiling, principalUserId: person.id });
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
      candidate: { kind: 'shared', version: { ...version, name: 'Referral intake' } },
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
    state: 'waiting' | 'stuck' | 'done',
  ) {
    const id = randomUUID();
    await db`insert into jobs(id,workspace_id,plan_id,plan_kind,version_id,key_mode,input,state,
      authority,started_by,expires_at,limits,ended_at)
      values (${id},${workspace},${parent.id},${parent.kind},${parent.revision},'occurrence','{}',${state},
        ${authority},${actor},now()+interval '1 day',${db.json(version.limits)},case when ${state}='done' then now() end)`;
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
  const recordActions = await context.request.get(
    `${accounts.url}/v1/job-record-actions?objectTypeId=${appointmentId}`,
    { headers },
  );
  expect(await recordActions.json()).toMatchObject({
    items: [{ planId: appointmentReminder.id, label: 'Send reminder' }],
  });
  const digest = await plan('Morning intake digest', 'Summarize yesterday’s appointment requests.');
  await db`insert into job_triggers(workspace_id,plan_id,status,mode,source_kind,source_spec,key_mode,created_by,next_tick_at)
    values (${workspace},${digest.id},'enabled','start','schedule','{"kind":"schedule","cron":"0 9 * * 1-5"}','occurrence',${actor},now()+interval '1 day')`;
  const failed = await plan(
    'Insurance details · בדיקת ביטוח',
    'Check that the insurance details are complete.',
    'paused',
  );
  await db`update job_plans set paused_reason='failures' where id=${failed.id}`;
  await job(failed, 'stuck');
  await plan(
    'New patient welcome',
    'Send a welcome note when a new patient is registered.',
    'paused',
  );
  await job(
    await plan(
      'December handoff · מסירה חד־פעמית',
      'Check follow-up notes.',
      'archived',
      false,
      'one_off',
    ),
    'done',
  );
  await job(digest, 'done');

  const list = page.getByRole('list', { name: 'Automations' });
  const needs = page.getByRole('list', { name: 'Needs attention' });
  const status = page.getByRole('button', { name: /^Status / });
  const group = (name: string) =>
    needs.getByRole('listitem').filter({ has: page.getByRole('heading', { name }) });
  await page.goto(`${app}/automations`);
  await expect(page.getByRole('heading', { name: /Needs attention\s*3/ })).toBeVisible();
  await expect(status).toHaveText(/Status:\s*Active/);
  await expect(list.getByRole('link', { name: 'Review changes' })).toHaveCount(0);
  const reception = list.getByRole('listitem').filter({
    has: page.getByRole('link', { name: 'Reception · קבלה' }),
  });
  await expect(reception).toContainText('Phone');
  await expect(reception).toContainText('Dec 12');
  const nested = list.getByRole('link', { name: 'Patient follow-up · מעקב' });
  await expect(reception).toContainText(/After the call:\s*Patient follow-up · מעקב/);
  const reminder = list.getByRole('link', { name: /Appointment reminder/ });
  await expect(
    list.getByRole('listitem').filter({
      has: page.getByRole('link', { name: /Appointment reminder/ }),
    }),
  ).toContainText(/From a record · Appointment/);
  await captureState(page, 'list-active');

  const insurance = group('Insurance details · בדיקת ביטוח');
  await expect(insurance.getByText('Paused after five failed runs')).toBeVisible();
  await expect(insurance.getByRole('link', { name: 'See what failed' })).toBeVisible();
  await expect(insurance.getByText(/A job\s*is stuck/)).toBeVisible();
  const draft = group('Referral intake');
  await expect(draft).toHaveCount(1);
  await expect(draft.getByText('Draft to review')).toBeVisible();
  await expect(draft.getByRole('link', { name: 'Review draft' })).toHaveAttribute(
    'href',
    new RegExp(`/jobs/drafts/${referralSetup.steps[0]?.draftId}$`),
  );
  await captureState(page, 'list-attention');
  const reviewStart = page
    .getByRole('region', { name: version.name, exact: true })
    .getByRole('link', { name: 'Review Start', exact: true });
  await needs
    .getByRole('listitem')
    .filter({ hasText: 'Review next week’s appointments' })
    .getByRole('link', { name: 'Continue setup' })
    .click();
  await expect(page).toHaveURL(new RegExp(`setup=${setup.requestId}`));
  await expect(reviewStart).toBeVisible();
  await expect(reviewStart).toHaveAttribute(
    'href',
    new RegExp(`/jobs/drafts/${setup.steps[0]?.draftId}$`),
  );
  await page.goto(`${accounts.url}${setup.statusPath}`);
  await expect(reviewStart).toBeVisible();
  await page.goto(`${app}/automations?filter=setups`);
  await expect(page.getByRole('heading', { name: /Needs attention\s*3/ })).toBeVisible();
  await expect(status).toHaveText(/Status:\s*Active/);

  await status.click();
  await page.getByRole('option', { name: 'Completed' }).click();
  await expect(page).toHaveURL(/filter=completed/);
  await expect(list.getByRole('listitem').filter({ hasText: 'December handoff' })).toContainText(
    'Done',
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
  await expect(list.locator(':scope > li')).toHaveCount(3);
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
    await checkHebrew(rtl, app);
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
    const reception = ownerQueue
      .getByRole('list', { name: 'Needs attention' })
      .getByRole('listitem')
      .filter({ has: ownerQueue.getByRole('heading', { name: 'Reception · קבלה' }) });
    await expect(reception).toHaveCount(1);
    await expect(reception.getByText('Voice changes to approve')).toBeVisible();
    await expect(reception.getByRole('link', { name: 'Review changes' })).toHaveAttribute(
      'href',
      new RegExp(`proposal=${proposal}$`),
    );
    await captureState(ownerQueue, 'list-concurrent-reviews');
    await reception.getByRole('link', { name: 'Review access' }).click();
    await expect(ownerQueue).toHaveURL(new URL(draft.reviewPath, accounts.url).href);
    const allow = ownerQueue.getByRole('button', { name: 'Allow access', exact: true });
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

test('dismisses stale and blocked change requests without changing the automation', async ({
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
  const second = await preparePause();
  expect(first.change?.state).toBe('pending');
  expect(second.change?.state).toBe('pending');
  await request(`/automations/requests/${second.requestId}/decision`, {
    decision: 'approve',
    expectedRevision: second.revision,
    impact: second.change?.digest,
    idempotencyKey: randomUUID(),
  });

  async function dismiss(setup: AutomationStatus, notice: string) {
    await page.goto(`${accounts.url}/app/w/control-reviews/automations`);
    const attention = page.getByRole('heading', { name: /Needs attention\s*1/ });
    await expect(attention).toBeVisible();
    await page
      .getByRole('list', { name: 'Needs attention' })
      .locator(`a[href*="setup=${setup.requestId}"]`)
      .first()
      .click();
    await expect(page.getByText(notice, { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Pause', exact: true })).toHaveCount(0);
    if (setup.requestId === first.requestId) await captureState(page, 'list-stale-review');
    await page.getByRole('button', { name: 'Dismiss review', exact: true }).click();
    const outcome = page.getByRole('status').filter({ hasText: 'Review closed.' });
    await expect(outcome).toBeFocused();
    await expect(page.getByText('Nothing needs you right now.')).toBeVisible();
    await page.reload();
    await expect(page.getByText('Review closed.', { exact: true })).toBeVisible();
  }

  await dismiss(first, 'The automation changed. Prepare a fresh review.');
  const blocked = await preparePause();
  expect(blocked.change?.state).toBe('blocked');
  await dismiss(blocked, 'This plan is no longer in the right state for this action.');
  const paused = await request<{ items: { ref: { id: string } }[] }>('/automations?view=paused');
  expect(paused.items).toMatchObject([{ ref: { id: draft.planId } }]);
});

async function checkHebrew(context: BrowserContext, app: string) {
  const page = await context.newPage();
  await page.addInitScript(`{
    new MutationObserver((_records, observer) => {
      if (!document.documentElement) return;
      document.documentElement.lang = 'he';
      document.documentElement.dir = 'rtl';
      observer.disconnect();
    }).observe(document, { childList: true });
  }`);
  await page.goto(`${app}/automations`);
  const title = page.getByRole('heading', { name: 'אוטומציות' });
  await expect(title).toBeVisible();
  await expect(page.getByRole('link', { name: /Appointment reminder/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: /דורש טיפול\s*3/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /^מצב / })).toHaveText(/מצב:\s*פעילות/);
  await captureState(page, 'list-active-hebrew');
  await expect(page.getByText('הטיוטה בבדיקה')).toHaveCount(0);
  await expect(page.getByText('סקירת התחלה', { exact: true }).first()).toBeVisible();
  await captureState(page, 'list-attention-hebrew');
}
