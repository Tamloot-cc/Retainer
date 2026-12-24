import { randomUUID } from 'node:crypto';
import {
  type JobCapabilities,
  type JobDraftReference,
  type JobStartReceipt,
  voiceAgentDefinition,
} from '@retainer/shared';
import { createOrganization, setOrganizationMember } from '../src/workspaces/organizations.js';
import { createWorkspace } from '../src/workspaces/workspaces.js';
import { expect, test } from './accounts-fixtures.js';

test.use({ withMicrosoft: false, jobsAuthoring: true });
const profile = { name: 'Ada Front', email: 'ada@clinic.test', sub: 'job-calls-admin' };
const shots = process.env.JOBS_SCREENSHOTS_DIR;

test('a plan that calls people says who calls and from where, and a job shows how each call went', async ({
  accounts,
  page,
  context,
}) => {
  test.setTimeout(90_000);
  const sql = accounts.owner;
  await accounts.signIn(context, profile);
  const org = await createOrganization(sql, { name: 'Clinic' });
  await setOrganizationMember(sql, { organization: org.id, email: profile.email, role: 'owner' });
  await createWorkspace(sql, {
    organization: org.id,
    name: 'Smile Clinic',
    slug: 'clinic-calls',
    template: 'clinic',
  });
  const [workspace] = await sql<
    { id: string }[]
  >`select id from workspaces where slug='clinic-calls'`;
  const workspaceId = workspace?.id ?? '';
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
  const actor = sql.json({ type: 'operator', id: 'fixture' });
  const [agent] = await sql<{ id: string }[]>`insert into voice_agents(workspace_id,name)
    values(${workspaceId},'Clinic follow-up') returning id`;
  const agentId = agent?.id ?? '';
  const [event] = await sql<{ id: string }[]>`select universal_id as id from object_types
    where workspace_id=${workspaceId} and name_singular='conversation'`;
  const definition = voiceAgentDefinition.parse({
    name: 'Clinic follow-up',
    language: 'English',
    instructions: 'Book the first visit.',
    event: event?.id,
    voice: {
      greeting: 'Hello, Smile Clinic.',
      outboundGreeting: 'Hello, this is Smile Clinic.',
    },
  });
  const [published] = await sql<{ id: string }[]>`insert into voice_agent_versions
    (workspace_id,agent_id,definition,published_by) values(${workspaceId},${agentId},
      ${sql.json(definition)},${actor}) returning id`;
  await sql`update voice_agents set active_version_id=${published?.id ?? ''} where id=${agentId}`;
  const [number] = await sql<{ id: string }[]>`insert into customer_numbers
    (workspace_id,number,provider,provider_id,assigned_by)
    values(${workspaceId},'+12025550137','twilio',${`PN${'c'.repeat(32)}`},${actor}) returning id`;
  const numberId = number?.id ?? '';

  const { record } = await request<{ record: { id: string } }>('/v1/objects/patient/records', {
    values: { name: 'Dana Levi', phones: '+12025550123' },
  });
  const { objects } = await request<JobCapabilities>('/v1/jobs/capabilities');
  const person = objects.find(({ name }) => name === 'patient')?.id ?? '';
  const draft = await request<JobDraftReference>('/v1/job-drafts', {
    kind: 'shared',
    version: {
      name: 'Book the first visit',
      description: 'Calls a new patient to book their first visit, up to three times.',
      goal: 'The patient has a first visit booked.',
      completionCriteria: 'The visit is booked, or the patient declined.',
      source:
        "export async function main(): Promise<JobReport> { return { ending: { kind: 'finish', outcome: 'Booked' }, notes: {}, log: '', changed: false }; }",
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      grantCeiling: {
        records: [{ operation: 'records.get', objectTypeId: person }],
        tools: [],
        model: false,
        calls: { agentId, numberId },
      },
      limits: { maxRuns: 10, maxDays: 14, maxSends: 3, runSeconds: 120 },
      recordAction: { objectTypeId: person, label: 'Call to book' },
      intentSteps: { call: { scope: 'job', operation: 'calls.place' } },
    },
  });
  await accounts.checkJobDrafts(workspaceId);
  await page.goto(new URL(draft.reviewPath, accounts.url).href);
  const can = page.getByRole('region', { name: 'What it can do' });
  await expect(can.getByText(/Clinic follow-up.*\+12025550137/)).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/plan-review.png`, fullPage: true });
  await page.getByRole('link', { name: 'Open decision' }).click();
  await page.getByRole('button', { name: 'Turn on', exact: true }).click();
  await expect(page.getByText('On since just now.')).toBeVisible();

  const { jobId } = await request<JobStartReceipt>(
    `/v1/job-plans/${draft.planId}/jobs`,
    { expectedVersionId: draft.versionId, focusRecordId: record.id, input: {} },
    { 'idempotency-key': randomUUID() },
  );
  // The story of two attempts: nobody answered the first, and the second is on the line.
  for (const [index, outcome] of (['no_answer', null] as const).entries()) {
    const at = new Date(Date.now() - (2 - index) * 3_600_000);
    const [run] = await sql<
      { id: string }[]
    >`insert into job_runs(workspace_id,job_id,number,version_id,
        state,retry_until,available_at,claimed_at,finished_at,notes_at_claim,reported_ending,changed)
      values(${workspaceId},${jobId},${index + 1},${draft.versionId},'settled',${at},${at},${at},${at},'{}',
        ${sql.json({ kind: 'wait', next: { at: new Date(Date.now() + 7_200_000).toISOString(), reason: 'The call has not ended' } })},
        true) returning id`;
    if (index === 0)
      await sql`update job_inbox set run_id=${run?.id ?? ''},handled_at=${at} where job_id=${jobId}`;
    else {
      const [receipt] = await sql<
        { id: string }[]
      >`insert into job_delivery_receipts(workspace_id,plan_id,
          source_kind,source_scope,source_id,request_hash,disposition,result_job_id)
        values(${workspaceId},${draft.planId},'customer_call','voice_agent',${randomUUID()},'fixture','delivered',${jobId})
        returning id`;
      await sql`insert into job_inbox(workspace_id,plan_id,job_id,receipt_id,seq,kind,payload,received_at,run_id,handled_at)
        values(${workspaceId},${draft.planId},${jobId},${receipt?.id ?? ''},100,'call','{}',${at},${run?.id ?? ''},${at})`;
    }
    const [action] = await sql<
      { id: string }[]
    >`insert into job_actions(workspace_id,job_id,first_run_id,
        intent_key,kind,operation,request_hash,request,status,effect_class,created_by,created_at,finished_at)
      values(${workspaceId},${jobId},${run?.id ?? ''},${`call-${index}`},'call','calls.place','fixture','{}','done','send',
        ${actor},${at},${at}) returning id`;
    await sql`insert into customer_conversations(workspace_id,agent_id,version_id,channel,direction,
        caller_number,status,outcome,admission_expires_at,deadline,model,created_at,
        called_record_id,from_number_id,goal,job_id,job_action_id)
      values(${workspaceId},${agentId},${published?.id ?? ''},'voice','outbound','+12025550123',
        ${outcome ? 'ended' : 'open'},${outcome},now()+interval '1 hour',now()+interval '1 hour','{}',${at},
        ${record.id},${numberId},'Book the first visit.',${jobId},${action?.id ?? ''})`;
  }
  await sql`update jobs set state='waiting',runs_started=2,send_count=2,next_run_at=null where id=${jobId}`;

  await page.goto(`${accounts.url}/app/w/clinic-calls/jobs/${jobId}`);
  await expect(page.getByText('Called +12025550123 · No answer')).toBeVisible();
  await expect(page.getByText('Called +12025550123 · On the call')).toBeVisible();
  await expect(page.getByText(/2 of 3 messages or calls/)).toBeVisible();
  await expect(page.getByText(/A phone call ended/)).toBeVisible();
  if (shots) await page.screenshot({ path: `${shots}/job-page.png`, fullPage: true });

  await page.goto(`${accounts.url}/app/w/clinic-calls/automations/${agentId}?tab=conversations`);
  const conversations = page.getByRole('region', { name: 'Conversations' });
  await expect(conversations.getByText('It called, no answer')).toBeVisible();
  await expect(conversations.getByRole('button', { name: 'What it did' })).toHaveCount(2);
  if (shots) await page.screenshot({ path: `${shots}/conversations.png`, fullPage: true });
});
