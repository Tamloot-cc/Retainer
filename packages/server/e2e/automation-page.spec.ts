import { randomUUID } from 'node:crypto';
import { voiceAgentDefinition } from '@retainer/shared';
import { createOrganization, setOrganizationMember } from '../src/workspaces/organizations.js';
import { createWorkspace } from '../src/workspaces/workspaces.js';
import { expect, test } from './accounts-fixtures.js';
import { chooseAccountLanguage } from './localization-helpers.js';
import { captureState } from './state-audit-capture.js';

// An agent with its own plan is one automation with one page (docs/specs/automations.md §3).
test.use({ withMicrosoft: false, jobsAuthoring: true, phoneFixture: true });

const profile = { name: 'Maya Chen', email: 'maya@example.test', sub: 'cedar-clinic-owner' };
const INBOX = '0ced3312-0fca-40da-aad8-3c0e43e764a7';

test('one automation has one page: its people, its conversations and its setup', async ({
  accounts,
  context,
  page,
}) => {
  test.setTimeout(120_000);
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
  const objects = await db<{ id: string; universal_id: string; name: string }[]>`
    select id,universal_id,name_singular as name from object_types where workspace_id=${workspace}`;
  const object = (name: string) => {
    const found = objects.find((entry) => entry.name === name);
    if (!found) throw new Error(`Missing ${name}`);
    return found;
  };
  const field = async (kind: string, field: string) => {
    const [found] = await db<{ universal_id: string }[]>`select universal_id from fields
      where workspace_id=${workspace} and object_type_id=${object(kind).id} and name=${field}`;
    if (!found) throw new Error(`Missing ${kind}.${field}`);
    return found.universal_id;
  };
  if (!person) throw new Error('Missing workspace fixtures');
  const headers = {
    origin: accounts.url,
    'x-retainer-client': 'web',
    'x-retainer-workspace': workspace,
  };
  const patient = async (name: string, email: string) => {
    const response = await context.request.post(`${accounts.url}/v1/objects/patient/records`, {
      headers,
      data: { values: { name, emails: email } },
    });
    expect(response.ok(), await response.text()).toBe(true);
    return ((await response.json()) as { record: { id: string } }).record.id;
  };
  const actor = db.json({ type: 'user', id: person.id, name: profile.name });
  const [agent, version, plan, revision, number] = Array.from({ length: 5 }, () => randomUUID());
  if (!agent || !version || !plan || !revision || !number) throw new Error('Missing ids');
  const name = 'Consultation to treatment';
  await db`insert into customer_numbers(id,workspace_id,number,provider,provider_id,assigned_by,whatsapp)
    values (${number},${workspace},'+12025550123','twilio',${`PN${'c'.repeat(32)}`},${actor},true)`;
  await db`insert into voice_agents(id,workspace_id,name) values (${agent},${workspace},${name})`;
  await db`insert into voice_agent_versions(id,workspace_id,agent_id,definition,published_by)
    values (${version},${workspace},${agent},${db.json(
      voiceAgentDefinition.parse({
        name,
        language: 'English',
        instructions:
          'Speak warmly and briefly. Help each patient prepare for treatment, and book visits in the mornings.',
        knowledge: 'The clinic is open Sunday to Thursday, 9:00 to 19:00.',
        event: object('conversation').universal_id,
        actions: [
          {
            kind: 'read',
            name: 'read_patient',
            description: 'Read the patient’s card',
            channels: ['voice', 'text'],
            object: object('patient').universal_id,
            fields: [await field('patient', 'name')],
          },
          {
            kind: 'create',
            name: 'callback',
            description: 'Leave a task for the team',
            channels: ['voice'],
            object: object('task').universal_id,
            values: {
              [await field('task', 'title')]: {
                source: 'caller',
                argument: 'task',
                type: 'string',
              },
            },
          },
          {
            kind: 'web_search',
            name: 'web_search',
            description: 'Find an imaging center near the patient',
          },
        ],
        handOver: 'callback',
        voice: {
          greeting: 'Hello, this is Cedar Clinic.',
          outboundGreeting: 'Hello, it’s Cedar Clinic.',
        },
        email: { style: 'Short emails, signed by the clinic.' },
      }),
    )},${actor})`;
  await db`update voice_agents set active_version_id=${version} where id=${agent}`;
  await db`insert into voice_agent_lines(workspace_id,agent_id,number_id) values (${workspace},${agent},${number})`;
  const limits = db.json({ maxRuns: 60, maxDays: 180, maxSends: 40, runSeconds: 60 });
  const record = (operation: string, kind: string) => ({
    operation,
    objectTypeId: object(kind).id,
  });
  const grant = {
    records: [
      record('records.get', 'patient'),
      record('records.patch', 'patient'),
      record('records.query', 'appointment'),
      record('records.upsert', 'task'),
    ],
    model: false,
    calls: { agentId: agent, numberId: number },
    tools: [
      {
        operation: 'inbox_send_email',
        functionId: randomUUID(),
        effectClass: 'send',
        inputDigest: 'fixture',
        outputDigest: 'fixture',
        registrationId: INBOX,
        connection: 'workspace',
        model: false,
      },
    ],
  };
  await db`insert into job_plans(id,workspace_id,kind,agent_id,created_by)
    values (${plan},${workspace},'shared',${agent},${actor})`;
  await db`insert into job_plan_versions(id,workspace_id,plan_id,number,name,description,goal,completion_criteria,
      source,source_digest,sdk_version,input_schema,intent_steps,grant_ceiling,limits,created_by,
      approved_at,approved_by,record_action,validation,note)
    values (${revision},${workspace},${plan},1,${name},
      'Stays with each patient from the first consultation until treatment starts. It sends the summary, helps with the preparations, and books and confirms visits.',
      'Help the patient start treatment.','Treatment has started, or the patient decides not to.',
      'export async function main() {}','fixture','2','{}','{}',
      ${db.json(grant)},${limits},${actor},now()-interval '8 days',${actor},
      ${db.json({ label: 'Start treatment follow-up', objectTypeId: object('patient').id })},
      '{"status":"valid","errors":[]}','First version')`;
  await db`update job_plans set status='active',active_version_id=${revision} where id=${plan}`;

  const job = async (
    focus: string,
    { state = 'waiting', standing, next }: { state?: string; standing: string; next?: number },
  ) => {
    const id = randomUUID();
    await db`insert into jobs(id,workspace_id,plan_id,plan_kind,version_id,key_mode,focus_record_id,input,state,
        authority,started_by,started_at,expires_at,limits,runs_started,ended_at,outcome)
      values (${id},${workspace},${plan},'shared',${revision},'record',${focus},'{}',${state},
        ${db.json({ records: [], tools: [], model: false, principalUserId: person.id, questionRecipientUserId: person.id, trigger: false, scopes: ['read', 'write'], accounts: [] })},
        ${actor},now()-interval '8 days',now()+interval '100 days',${limits},1,
        ${state === 'done' ? db`now()-interval '1 day'` : null},${state === 'done' ? standing : null})`;
    const run = randomUUID();
    await db`insert into job_runs(id,workspace_id,job_id,number,version_id,state,retry_until,available_at,claimed_at,
        finished_at,notes_at_claim,log_line)
      values(${run},${workspace},${id},1,${revision},'settled',now(),now(),now()-interval '3 hours',now(),'{}',${standing})`;
    if (next)
      await db`update jobs set timer_at=now()+${next}*interval '1 day',
        timer_reason='Asks how the X-ray went, then offers times to start treatment.' where id=${id}`;
    return { id, run };
  };
  const email = (
    { id, run }: { id: string; run: string },
    to: string,
    subject: string,
    hours: number,
  ) =>
    db`insert into job_actions(workspace_id,job_id,first_run_id,intent_key,kind,operation,
        request_hash,request,account_binding,status,effect_class,created_by,dispatch_at,created_at)
      values(${workspace},${id},${run},${randomUUID()},'tool','inbox_send_email','hash',
        ${db.json({ input: { to, subject } })},${db.json({ registrationId: INBOX, provider: 'resend_inbox' })},
        'done','send','{"type":"agent","id":"fixture"}',now()-${hours}*interval '1 hour',now()-${hours}*interval '1 hour')`;
  const [dana, omer, noam, yael] = [
    await patient('Dana Levi', 'dana@example.test'),
    await patient('Omer Katz', 'omer@example.test'),
    await patient('Noam Adler', 'noam@example.test'),
    await patient('Yael Stern', 'yael@example.test'),
  ];
  const danaJob = await job(dana ?? '', {
    standing: 'Waiting for the X-ray on Sunday.',
    next: 3,
  });
  const omerJob = await job(omer ?? '', {
    state: 'needs_you',
    standing: 'Asks if he can pay in 24 instalments.',
  });
  const noamJob = await job(noam ?? '', {
    standing: 'Chose Tuesday at 14:00 for his first visit.',
  });
  await job(yael ?? '', { state: 'done', standing: 'Treatment started.' });
  await db`insert into job_questions(workspace_id,job_id,record_id,recipient_user_id,question)
    values(${workspace},${omerJob.id},${omer ?? ''},${person.id},'Can Omer pay in 24 instalments?')`;
  await email(danaJob, 'dana@example.test', 'Your consultation summary', 3);
  await email(noamJob, 'noam@example.test', 'Your first visit', 26);
  const conversation = (
    channel: string,
    direction: string,
    from: string,
    hours: number,
    summary: string,
    jobId: string | null = null,
  ) => db`insert into customer_conversations(workspace_id,agent_id,version_id,job_id,channel,direction,
      caller_number,status,admission_expires_at,deadline,model,started_at,ended_at,outcome,finish,text_history)
    values(${workspace},${agent},${version},${jobId},${channel},${direction},${from},'ended',now(),now(),'{}',
      now()-${hours}*interval '1 hour',now()-${hours}*interval '1 hour'+interval '3 minutes','answered',
      ${db.json({ summary, outcome: 'answered', transcript: [] })},
      '[{"role":"user","text":"Hi","at":"2026-01-01T00:00:00Z"},{"role":"assistant","text":"Hello","at":"2026-01-01T00:00:01Z"}]')`;
  await conversation(
    'text',
    'inbound',
    '+12025550188',
    1,
    'Asked if there is parking near the clinic.',
  );
  await conversation('voice', 'inbound', '+12025550199', 27, 'Asked about opening hours.');

  const app = `${accounts.url}/app/w/cedar-clinic`;
  await page.goto(`${app}/automations`);
  const list = page.getByRole('list', { name: 'Automations' });
  await expect(list.getByRole('link', { name })).toBeVisible();
  await expect(list.getByText('3 patients')).toBeVisible();
  await expect(list.getByRole('list', { name: 'Reaches people by' })).toContainText(
    /Email.*WhatsApp.*Phone/,
  );
  await captureState(page, 'automation-list');

  await list.getByRole('link', { name }).click();
  await expect(page).toHaveURL(new RegExp(`/automations/${agent}$`));
  await expect(page.getByRole('link', { name: 'Dana Levi' })).toBeVisible();
  const people = page.getByRole('list', { name: 'In progress' }).getByRole('listitem');
  await expect(people.first()).toContainText('Omer Katz');
  await expect(people.first().getByRole('link', { name: 'Answer' })).toBeVisible();
  await captureState(page, 'automation-patients');
  await page.getByRole('button', { name: /^Ended/ }).click();
  await expect(page.getByRole('link', { name: 'Yael Stern' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Dana Levi' })).toHaveCount(0);

  await page.getByRole('button', { name: /^Conversations/ }).click();
  await expect(page.getByText('Asked if there is parking')).toBeVisible();
  await expect(page.getByText('Your consultation summary')).toBeVisible();
  await captureState(page, 'automation-conversations');
  await page.getByRole('button', { name: /^Phone/ }).click();
  await expect(page).toHaveURL(/channel=phone/);
  await expect(page.getByText('Asked about opening hours.')).toBeVisible();
  await expect(page.getByText('Your consultation summary')).toHaveCount(0);

  await page.getByRole('button', { name: 'Setup' }).click();
  const setup = page.getByRole('navigation', { name: 'Setup' });
  for (const [section, heading] of [
    ['Goal and instructions', 'Goal and instructions'],
    ['Starts and ends', 'Starts and ends'],
    ['What the agent can do', 'What the agent can do'],
    ['Limits', 'Limits'],
    ['Email', 'Email'],
    ['WhatsApp', 'WhatsApp'],
    ['Phone', 'Phone'],
    ['Changes', 'Changes'],
  ] as const) {
    await setup.getByRole('button', { name: new RegExp(`^${section}`) }).click();
    await expect(page.getByRole('region', { name: heading, exact: true })).toBeVisible();
    if (section === 'What the agent can do')
      await expect(page.getByText('Search the web')).toBeVisible();
    if (section === 'Email')
      await expect(page.getByText('Short emails, signed by the clinic.')).toBeVisible();
    await captureState(page, `automation-setup-${section.toLowerCase().replaceAll(' ', '-')}`);
  }

  // One channel turns off by itself, and back on.
  await setup.getByRole('button', { name: /^Phone/ }).click();
  await page.getByRole('button', { name: 'Turn off' }).click();
  await expect(setup.getByRole('button', { name: 'Phone Off' })).toBeVisible();
  await page.getByRole('button', { name: 'Turn on' }).click();
  await expect(setup.getByRole('button', { name: 'Phone On' })).toBeVisible();

  // One Pause for all of it.
  const reason = async () =>
    (await db`select pause_reason from voice_agents where id=${agent}`)[0]?.pause_reason;
  await page.getByRole('button', { name: 'Pause' }).click();
  await expect(page.getByRole('dialog')).toContainText('in every channel');
  await captureState(page, 'automation-pause');
  await page.getByRole('dialog').getByRole('button', { name: 'Pause' }).click();
  await expect.poll(reason).toBe('admin');
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect.poll(reason).toBeNull();

  // The plan's old address, and the agent's, open the same page.
  for (const old of [`/jobs/plans/${plan}`, `/voice-agents/${agent}?tab=how`]) {
    await page.goto(`${app}${old}`);
    await expect(page).toHaveURL(/\/automations\//);
    await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible();
  }

  await page.getByRole('link', { name: 'Dana Levi' }).click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${danaJob.id}$`));
  await expect(page.getByRole('region', { name: 'Now and next' })).toContainText('X-ray');
  await expect(page.getByLabel('Tell it something about Dana Levi')).toBeVisible();
  await captureState(page, 'automation-person');

  // The same pages in Hebrew, right to left.
  await page.goto(`${accounts.url}/app/account`);
  await chooseAccountLanguage(page, 'he');
  for (const [state, path] of [
    ['list', '/automations'],
    ['patients', `/automations/${agent}`],
    ['conversations', `/automations/${agent}?tab=conversations`],
    ['setup-starts', `/automations/${agent}?tab=setup&section=starts`],
    ['setup-may', `/automations/${agent}?tab=setup&section=may`],
    ['setup-phone', `/automations/${agent}?tab=setup&section=phone`],
    ['setup-changes', `/automations/${agent}?tab=setup&section=changes`],
    ['person', `/jobs/${danaJob.id}`],
  ] as const) {
    await page.goto(`${app}${path}`);
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.getByText(/^טוען/)).toHaveCount(0);
    await expect(page.getByRole('heading', { level: 1 })).not.toHaveText('אוטומציה');
    await expect(page.getByRole('main').getByRole('heading').first()).toBeVisible();
    await captureState(page, `automation-he-${state}`);
  }
});
