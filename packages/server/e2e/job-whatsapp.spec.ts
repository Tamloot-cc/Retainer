import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  JOB_WHATSAPP_OPERATION,
  type JobCapabilities,
  type JobDraftReference,
  type JobStartReceipt,
  voiceAgentDefinition,
} from '@retainer/shared';
import { inWorkspace } from '../src/db/tx.js';
import { logWhatsAppEvent } from '../src/memory/whatsapp-event.js';
import { changeWhatsAppTemplate } from '../src/operator/whatsapp-templates.js';
import { createOrganization, setOrganizationMember } from '../src/workspaces/organizations.js';
import { createWorkspace } from '../src/workspaces/workspaces.js';
import { expect, test } from './accounts-fixtures.js';

test.use({ withMicrosoft: false, jobsAuthoring: true });

test('reviews the sender and template and shows delivery on the job and event', async ({
  accounts,
  page,
  context,
}) => {
  test.setTimeout(90_000);
  const sql = accounts.owner;
  const profile = { name: 'Ada Front', email: 'ada@clinic.test', sub: 'job-whatsapp-admin' };
  await accounts.signIn(context, profile);
  const org = await createOrganization(sql, { name: 'Clinic' });
  await setOrganizationMember(sql, { organization: org.id, email: profile.email, role: 'owner' });
  const workspace = await createWorkspace(sql, {
    organization: org.id,
    name: 'Smile Clinic',
    slug: 'clinic-wa',
    template: 'clinic',
  });
  const { id: workspaceId } = workspace;
  const request = async <T>(path: string, data?: unknown, headers: Record<string, string> = {}) => {
    const response = await context.request.fetch(`${accounts.url}${path}`, {
      headers: {
        origin: accounts.url,
        'x-retainer-client': 'web',
        'x-retainer-workspace': workspaceId,
        ...headers,
      },
      ...(data !== undefined ? { method: 'POST', data } : {}),
    });
    expect(response.ok(), await response.text()).toBe(true);
    return (await response.json()) as T;
  };
  const actor = { type: 'system', id: 'fixture' } as const;
  const sender = '+12025550137';
  const recipient = '+12025550123';
  const [agent] = await sql<{ id: string }[]>`insert into voice_agents(workspace_id,name)
    values(${workspaceId},'Clinic reception') returning id`;
  const [event] = await sql<{ id: string }[]>`select id from object_types
    where workspace_id=${workspaceId} and name_singular='conversation'`;
  const definition = voiceAgentDefinition.parse({
    name: 'Clinic reception',
    language: 'English',
    instructions: 'Help people with their visit.',
    event: event?.id,
    voice: { greeting: 'Hello, Smile Clinic.' },
  });
  const [published] = await sql<{ id: string }[]>`insert into voice_agent_versions
    (workspace_id,agent_id,definition,contracts,published_by) values(${workspaceId},${agent?.id ?? ''},
      ${sql.json(definition)},${sql.json({ tools: {}, owners: {} })},${sql.json(actor)}) returning id`;
  await sql`update voice_agents set active_version_id=${published?.id ?? ''} where id=${agent?.id ?? ''}`;
  const [number] = await sql<{ id: string }[]>`insert into customer_numbers
    (workspace_id,number,provider,provider_id,assigned_by,whatsapp)
    values(${workspaceId},${sender},'twilio',${`PN${'c'.repeat(32)}`},${sql.json(actor)},true) returning id`;
  await sql`insert into voice_agent_lines(workspace_id,agent_id,number_id)
    values(${workspaceId},${agent?.id ?? ''},${number?.id ?? ''})`;
  const { template } = await changeWhatsAppTemplate(sql, workspaceId, {
    add: `HX${'d'.repeat(32)}`,
    provider: {
      lookup: async () => ({
        name: 'booking_confirmation',
        language: 'he',
        header: 'מרפאת סמייל',
        body: 'הפגישה שלך נקבעה ליום {{1}}.',
        footer: 'נתראה בקרוב',
        variables: ['1', '2'],
        buttons: [
          { type: 'reply', text: 'מגיעים' },
          { type: 'url', text: 'פרטי הפגישה', url: 'https://clinic.example/visit/{{2}}' },
        ],
      }),
    },
  });
  const { record } = await request<{ record: { id: string } }>('/v1/objects/patient/records', {
    values: { name: 'Dana Levi', phones: recipient },
  });
  const { objects } = await request<JobCapabilities>('/v1/jobs/capabilities');
  const person = objects.find(({ name }) => name === 'patient')?.id ?? '';
  const draft = await request<JobDraftReference>('/v1/job-drafts', {
    kind: 'shared',
    version: {
      name: 'Confirm the visit',
      goal: 'Confirm a booked visit by WhatsApp.',
      completionCriteria: 'WhatsApp accepts the booking confirmation.',
      source:
        "export async function main(): Promise<JobReport> { return { ending: { kind: 'finish', outcome: 'Confirmed' }, notes: {}, log: '', changed: false }; }",
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      grantCeiling: {
        records: [{ operation: 'records.get', objectTypeId: person }],
        tools: [],
        model: false,
        messages: { numberId: number?.id, templates: [template] },
      },
      limits: { maxRuns: 10, maxDays: 14, maxSends: 3, runSeconds: 120 },
      intentSteps: { send: { scope: 'job', operation: JOB_WHATSAPP_OPERATION } },
    },
  });
  await accounts.checkJobDrafts(workspaceId);
  const capture = async (label: string) => {
    const dir = process.env.WHATSAPP_SCREENSHOTS_DIR;
    if (!dir) return;
    await page.screenshot({ path: join(dir, `${label}.png`) });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: join(dir, `${label}-phone.png`) });
    await page.setViewportSize({ width: 1440, height: 1000 });
  };
  await page.goto(new URL(draft.reviewPath, accounts.url).href);
  await expect(
    page.getByText(/Sends WhatsApp messages from \+12025550137 \(Clinic reception\)/).first(),
  ).toBeVisible();
  await expect(page.getByText('הפגישה שלך נקבעה ליום {{1}}.').first()).toBeVisible();
  await expect(page.getByText(/https:\/\/clinic.example\/visit\/\{\{2\}\}/).first()).toBeVisible();
  await expect(page.getByText(/up to 3 WhatsApp messages/).first()).toBeVisible();
  await capture('template-approval');
  await page.getByRole('link', { name: 'Open decision' }).click();
  await page.getByRole('button', { name: 'Turn on', exact: true }).click();
  await expect(page.getByText('On since just now.')).toBeVisible();

  const { jobId } = await request<JobStartReceipt>(
    `/v1/job-plans/${draft.planId}/jobs`,
    { expectedVersionId: draft.versionId, focusRecordId: record.id, input: {} },
    { 'idempotency-key': randomUUID() },
  );
  const at = new Date(Date.now() - 60_000);
  const [run] = await sql<
    { id: string }[]
  >`insert into job_runs(workspace_id,job_id,number,version_id,
    state,retry_until,available_at,claimed_at,finished_at,notes_at_claim)
    values(${workspaceId},${jobId},1,${draft.versionId},'settled',${at},${at},${at},${at},'{}') returning id`;
  const action = randomUUID();
  const eventId = await inWorkspace(sql, workspaceId, (tx) =>
    logWhatsAppEvent(tx, workspaceId, actor, {
      id: action,
      eventType: event?.id ?? '',
      focus: record.id,
      recordId: record.id,
      to: recipient,
      at,
      summary: 'The business sent a WhatsApp message.\nהפגישה שלך נקבעה ליום שני.',
    }),
  );
  await sql`insert into job_actions(id,workspace_id,job_id,first_run_id,intent_key,kind,operation,
    request_hash,request,status,effect_class,created_by,created_at,finished_at,result)
    values(${action},${workspaceId},${jobId},${run?.id ?? ''},'booking','whatsapp',${JOB_WHATSAPP_OPERATION},
      'fixture','{}','done','send',${sql.json(actor)},${at},${at},
      ${sql.json({ status: 'failed', eventId, reason: 'twilio_63016' })})`;
  await sql`update jobs set state='waiting',runs_started=1,send_count=1,next_run_at=null where id=${jobId}`;
  await page.goto(`${accounts.url}/app/w/clinic-wa/jobs/${jobId}`);
  await expect(page.getByText('Sent a WhatsApp message · It wasn’t delivered')).toBeVisible();
  await page.getByText('What the agent did', { exact: true }).click();
  await expect(page.getByText('Delivery failed (Twilio 63016)')).toBeVisible();
  await capture('job-delivery');
  await page.getByRole('link', { name: 'Open message' }).click();
  await expect(page.getByText('Delivery failed (Twilio 63016)')).toBeVisible();
  await expect(page.getByText(/הפגישה שלך נקבעה ליום שני/)).toBeVisible();
  await capture('message-event');
});
