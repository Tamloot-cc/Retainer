import { randomUUID } from 'node:crypto';
import { voiceAgentDefinition } from '@retainer/shared';
import { createOrganization, setOrganizationMember } from '../src/workspaces/organizations.js';
import { createWorkspace } from '../src/workspaces/workspaces.js';
import { expect, test } from './accounts-fixtures.js';
import { captureState } from './state-audit-capture.js';

// An agent with its own plan is one automation (docs/specs/automation-agents.md 9).
test.use({ withMicrosoft: false, jobsAuthoring: true, phoneFixture: true });

const profile = { name: 'Maya Chen', email: 'maya@example.test', sub: 'cedar-clinic-owner' };

test('shows an agent and its assignments as one automation, and pauses them together', async ({
  accounts,
  context,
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
  const [event] = await db<{ universal_id: string }[]>`select universal_id from object_types
    where workspace_id=${workspace} and name_singular='conversation'`;
  if (!person || !event) throw new Error('Missing workspace fixtures');
  const actor = db.json({ type: 'user', id: person.id });
  const [agent, version, plan, revision, job] = Array.from({ length: 5 }, () => randomUUID());
  if (!agent || !version || !plan || !revision || !job) throw new Error('Missing ids');
  const name = 'Service agent · מלווה הטיפול';
  await db`insert into voice_agents(id,workspace_id,name) values (${agent},${workspace},${name})`;
  await db`insert into voice_agent_versions(id,workspace_id,agent_id,definition,published_by)
    values (${version},${workspace},${agent},${db.json(
      voiceAgentDefinition.parse({
        name,
        language: 'English',
        instructions: 'Accompany patients from consultation to treatment.',
        event: event.universal_id,
        voice: { greeting: 'Hello, this is Cedar Clinic.' },
      }),
    )},${actor})`;
  await db`update voice_agents set active_version_id=${version} where id=${agent}`;
  const limits = db.json({ maxRuns: 2, maxDays: 3, maxSends: 0 });
  await db`insert into job_plans(id,workspace_id,kind,agent_id,created_by)
    values (${plan},${workspace},'shared',${agent},${actor})`;
  await db`insert into job_plan_versions(id,workspace_id,plan_id,number,name,goal,completion_criteria,
      source,source_digest,sdk_version,input_schema,intent_steps,grant_ceiling,limits,created_by,
      approved_at,approved_by)
    values (${revision},${workspace},${plan},1,'Accompany a patient','Start treatment.','Treatment started.',
      'export async function main() {}','fixture','2','{}','{}',
      ${db.json({ records: [], tools: [], model: false })},${limits},${actor},now(),${actor})`;
  await db`update job_plans set status='active',active_version_id=${revision} where id=${plan}`;
  await db`insert into jobs(id,workspace_id,plan_id,plan_kind,version_id,key_mode,input,state,
      authority,started_by,expires_at,limits)
    values (${job},${workspace},${plan},'shared',${revision},'occurrence','{}','waiting',
      ${db.json({ records: [], tools: [], model: false, principalUserId: person.id, questionRecipientUserId: person.id, trigger: false, scopes: ['read', 'write'], accounts: [] })},
      ${actor},now()+interval '1 day',${limits})`;

  const app = `${accounts.url}/app/w/cedar-clinic`;
  await page.goto(`${app}/automations`);
  const list = page.getByRole('list', { name: 'Automations' });
  await expect(list.getByRole('link', { name })).toBeVisible();
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(page.getByText('Accompany a patient')).toHaveCount(0);
  await captureState(page, 'agent-one-row');

  await list.getByRole('link', { name }).click();
  await page.getByRole('button', { name: 'Assignments 1' }).click();
  await expect(page).toHaveURL(/tab=assignments/);
  await expect(page.getByRole('link', { name: 'Accompany a patient' })).toHaveAttribute(
    'href',
    new RegExp(`/jobs/${job}$`),
  );
  await captureState(page, 'agent-assignments');
  await page.getByRole('button', { name: /^Ended/ }).click();
  await expect(page.getByRole('link', { name: 'Accompany a patient' })).toHaveCount(0);

  await page.getByRole('button', { name: 'Pause agent' }).click();
  await expect
    .poll(
      async () =>
        (await db`select pause_reason from voice_agents where id=${agent}`)[0]?.pause_reason,
    )
    .toBe('admin');
  await page.getByRole('button', { name: 'Resume agent' }).click();
  await expect
    .poll(
      async () =>
        (await db`select pause_reason from voice_agents where id=${agent}`)[0]?.pause_reason,
    )
    .toBeNull();

  await page.getByRole('button', { name: 'How it works' }).click();
  await page.getByRole('link', { name: 'How it follows up, and what it may do' }).click();
  await expect(page).toHaveURL(new RegExp(`/jobs/plans/${plan}`));
});
