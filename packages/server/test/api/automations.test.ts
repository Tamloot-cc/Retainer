import { randomUUID } from 'node:crypto';
import { RetainerClient } from '@retainer/sdk';
import type { AutomationPage } from '@retainer/shared';
import { expect, it } from 'vitest';
import { createJobsApi } from '../../src/api/routes/jobs-service.js';
import type { Caller } from '../../src/caller.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { Jobs } from '../../src/jobs/service.js';
import { inProcessMcp } from '../../src/mcp/in-process.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../../src/workspaces/organizations.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { ORIGIN, startAccountsApp } from '../helpers/accounts.js';
import { useTestDatabase } from '../helpers/db.js';

const db = useTestDatabase();

it('groups only permitted work before search, counts, sorting and keyset pagination', async () => {
  const sql = db.connect({ role: RUNTIME_ROLE });
  const catalog = new ExtensionCatalog([]).runtime;
  const jobs = createJobsApi(sql, new Jobs(sql, { catalog, approvalSecret: 'automations-test' }), {
    catalog,
    model: false,
    agent: false,
  });
  const app = startAccountsApp(db, { jobs });
  const org = await createOrganization(db.owner, { name: 'Automations' });
  async function signIn(role: 'owner' | 'editor' | 'viewer') {
    const email = `${role}@automations.example.test`;
    const person = await app.signIn({ email, name: role, sub: role });
    await setOrganizationMember(db.owner, {
      organization: org.id,
      email,
      role: role === 'owner' ? 'owner' : 'member',
    });
    return { ...person, email };
  }
  const [owner, editor, viewer] = await Promise.all([
    signIn('owner'),
    signIn('editor'),
    signIn('viewer'),
  ]);
  const workspace = await createWorkspace(db.owner, {
    name: 'Automations',
    slug: 'automations-tests',
    organization: org.id,
    template: 'starter',
  });
  for (const [person, role] of [
    [editor, 'editor'],
    [viewer, 'viewer'],
  ] as const)
    await setWorkspaceMember(db.owner, { workspace: workspace.id, email: person.email, role });
  const client = (person: typeof owner, server = app) =>
    new RetainerClient({
      baseUrl: ORIGIN,
      workspace: workspace.id,
      fetch: async (input, init) => {
        const request = new Request(input, init);
        request.headers.set('cookie', person.cookie);
        request.headers.set('origin', ORIGIN);
        return server.api.request(request);
      },
    });
  const ws = workspace.id;
  const actor = { type: 'user', id: owner.userId };
  const limits = { maxRuns: 1, maxDays: 1, maxSends: 0 };
  const voice = randomUUID(),
    reception = randomUUID(),
    spare = randomUUID();
  await db.owner`insert into voice_agents (id,workspace_id,name) values
    (${voice},${ws},'Outreach Voice'),(${reception},${ws},'Reception'),(${spare},${ws},'Do not match % unless literal')`;
  await db.owner`insert into voice_agent_lines (workspace_id,agent_id,slug) values (${ws},${reception},'public-link')`;
  async function plan(
    name: string,
    kind: 'shared' | 'one_off',
    person: string | null,
    status: string,
    voiceId?: string,
  ) {
    const id = randomUUID(),
      version = randomUUID();
    await db.owner`insert into job_plans (id,workspace_id,kind,owner_user_id,created_by)
      values (${id},${ws},${kind},${person},${db.owner.json(actor)})`;
    const grant = voiceId ? { calls: { agentId: voiceId } } : {};
    await db.owner`insert into job_plan_versions (id,workspace_id,plan_id,number,name,description,goal,
      completion_criteria,source,source_digest,sdk_version,input_schema,intent_steps,grant_ceiling,limits,created_by)
      values (${version},${ws},${id},1,${name},'Shared description','Goal','Done','SECRET_SOURCE','digest','2',
        '{}'::jsonb,'{}'::jsonb,${db.owner.json(grant)},${db.owner.json(limits)},${db.owner.json(actor)})`;
    if (status !== 'draft')
      await db.owner`update job_plans set status=${status},active_version_id=${version} where id=${id}`;
    return { id, version, kind };
  }
  async function job(
    p: Awaited<ReturnType<typeof plan>>,
    principal: string,
    state: 'waiting' | 'stuck' | 'done',
  ) {
    const id = randomUUID();
    await db.owner`insert into jobs (id,workspace_id,plan_id,plan_kind,version_id,key_mode,input,state,
      authority,started_by,expires_at,limits,ended_at)
      values (${id},${ws},${p.id},${p.kind},${p.version},'occurrence','{"private":"NEVER_MATCH"}',
        ${state},${db.owner.json({ principalUserId: principal, records: [], tools: [], model: false })},${db.owner.json(actor)},
        now()+interval '1 day',${db.owner.json(limits)},case when ${state}='done' then now() end)`;
    return id;
  }
  const shared = await plan('Team outreach', 'shared', null, 'active', voice);
  const archived = await plan('Old team work', 'shared', null, 'archived');
  const privatePlan = await plan('Dana private work', 'one_off', owner.userId, 'active');
  const privateDraft = await plan('Private review', 'one_off', owner.userId, 'draft');
  const memberPlan = await plan('My one-time check', 'one_off', editor.userId, 'active');
  const stuck = await job(shared, editor.userId, 'stuck');
  await job(shared, owner.userId, 'waiting');
  const completed = await job(shared, editor.userId, 'done');
  const oldJob = await job(archived, editor.userId, 'waiting');
  const hidden = await job(privatePlan, owner.userId, 'waiting');
  const question = randomUUID();
  await db.owner`insert into job_questions (id,workspace_id,job_id,recipient_user_id,question)
    values (${question},${ws},${hidden},${editor.userId},'Which option should I choose?')`;
  const once = await job(memberPlan, editor.userId, 'done');

  const asEditor = client(editor);
  const all = await asEditor.listAutomations();
  const refs = all.items.map(({ ref }) => ref.id);
  expect(refs).toEqual(
    expect.arrayContaining([shared.id, question, oldJob, once, reception, spare]),
  );
  for (const excluded of [hidden, privateDraft.id, privatePlan.id, memberPlan.id, completed, voice])
    expect(refs).not.toContain(excluded);
  expect(all.items.find(({ ref }) => ref.id === shared.id)).toMatchObject({
    exceptions: [{ ref: { kind: 'job', id: stuck }, attention: ['stuck'] }],
  });
  expect(all.items.find(({ ref }) => ref.id === shared.id)).not.toHaveProperty('counts');
  expect(all.items.find(({ ref }) => ref.id === question)).toMatchObject({
    name: null,
    recordLabel: null,
  });
  expect(await asEditor.agentQuestion(question)).toEqual({
    id: question,
    question: 'Which option should I choose?',
    options: [],
  });
  await expect(client(viewer).agentQuestion(question)).rejects.toMatchObject({ status: 404 });
  expect((await asEditor.job(oldJob)).automationPlanId).toBeUndefined();
  expect((await asEditor.job(once)).canMakeReusable).toBe(true);
  expect((await client(owner).job(once)).canMakeReusable).toBeUndefined();
  expect((await client(owner).listAutomations({ q: 'Team outreach' })).items[0]?.counts).toEqual({
    active: 2,
    attention: 1,
  });
  expect((await client(viewer).listAutomations({ q: 'Team outreach' })).items[0]).toMatchObject({
    state: 'ready',
    attention: [],
    exceptions: [],
  });

  const attention = await asEditor.listAutomations({ filter: 'attention' });
  expect(attention.items.map(({ ref }) => ref.id).sort()).toEqual([question, shared.id].sort());
  expect(
    (await asEditor.listAutomations({ filter: 'completed' })).items.map(({ ref }) => ref.id),
  ).toEqual([once, completed]);
  expect((await asEditor.voiceUsedBy(voice)).items.map(({ ref }) => ref.id)).toEqual([shared.id]);
  expect((await asEditor.listAutomations({ q: ' % ' })).items.map(({ ref }) => ref.id)).toEqual([
    spare,
  ]);
  for (const q of ['Dana', 'NEVER_MATCH', 'SECRET_SOURCE'])
    expect((await asEditor.listAutomations({ q })).items).toEqual([]);
  await expect(asEditor.listAutomations({ cursor: 'bogus' })).rejects.toMatchObject({
    status: 400,
  });
  const paged: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await asEditor.listAutomations({ limit: 2, ...(cursor && { cursor }) });
    paged.push(...page.items.map(({ ref }) => ref.id));
    cursor = page.nextCursor ?? undefined;
  } while (cursor && paged.length < 20);
  expect(paged).toEqual(refs);

  const disabled = await client(editor, startAccountsApp(db)).listAutomations();
  expect(disabled.unavailable).toContain('jobs');
  expect(disabled.items.map(({ ref }) => ref.id)).toContain(reception);
  expect(disabled.items.map(({ ref }) => ref.id)).not.toContain(shared.id);

  // Large histories stay under their plan in All, and Completed pages at a tied timestamp.
  await db.owner`insert into jobs(workspace_id,plan_id,plan_kind,version_id,key_mode,input,state,
    authority,started_by,expires_at,limits,ended_at)
    select ${ws},${shared.id},'shared',${shared.version},'occurrence','{}','done',
      ${db.owner.json({ principalUserId: editor.userId })},${db.owner.json(actor)},now(),${db.owner.json(limits)},now()
    from generate_series(1,5000)`;
  const grouped = await asEditor.listAutomations({ q: 'TEAM OUTREACH' });
  expect(grouped.items.map(({ ref }) => ref.id)).toEqual([shared.id]);
  const first = await asEditor.listAutomations({ filter: 'completed', limit: 3 });
  expect(first.nextCursor).not.toBeNull();
  const second = await asEditor.listAutomations({
    filter: 'completed',
    limit: 3,
    cursor: first.nextCursor ?? '',
  });
  expect(new Set([...first.items, ...second.items].map(({ ref }) => ref.id)).size).toBe(6);

  // Publication review follows an outbound voice into the rows that use it.
  await db.owner`insert into voice_agent_proposals(workspace_id,agent_id,definition,proposed_by)
    values (${ws},${voice},'{}',${db.owner.json(actor)}),(${ws},${spare},'{}',${db.owner.json(actor)})`;
  const livePlan = await plan('Make a call now', 'one_off', editor.userId, 'active');
  const live = await job(livePlan, editor.userId, 'waiting');
  await db.owner`update jobs set authority=authority || jsonb_build_object('calls',jsonb_build_object('agentId',${spare}::text))
    where id=any(${[once, live]}::uuid[])`;
  const asAdmin = client(owner);
  const adminAttention = (await asAdmin.listAutomations({ filter: 'attention' })).items;
  expect(adminAttention.find(({ ref }) => ref.id === shared.id)?.attention).toContain(
    'voice_review',
  );
  expect(adminAttention.find(({ ref }) => ref.id === live)?.attention).toContain('voice_review');
  expect(adminAttention.map(({ ref }) => ref.id)).not.toContain(once);
  expect(adminAttention.map(({ ref }) => ref.id)).not.toContain(voice);
  expect(adminAttention.map(({ ref }) => ref.id)).not.toContain(spare);
  expect(
    (await asEditor.listAutomations({ filter: 'attention' })).items.flatMap(
      ({ attention }) => attention,
    ),
  ).not.toContain('voice_review');
  await db.owner`update jobs set state='done',ended_at=now() where id=${live}`;
  const afterFinish = (await asAdmin.listAutomations({ filter: 'attention' })).items;
  expect(afterFinish.find(({ ref }) => ref.id === spare)).toMatchObject({
    ref: { kind: 'voice_agent', id: spare },
    attention: ['voice_review'],
  });
  expect(afterFinish.map(({ ref }) => ref.id)).not.toContain(live);
  expect(afterFinish.map(({ ref }) => ref.id)).not.toContain(once);

  const mcp = inProcessMcp(sql, { jobs });
  const caller: Caller = {
    workspaceId: ws,
    actor: { type: 'agent', id: 'read-only' },
    scopes: ['read'],
  };
  const result = await mcp(caller, 'tools/call', {
    name: 'list_automations',
    arguments: { q: 'Reception' },
  });
  expect(result.isError).toBeUndefined();
  expect((result.structuredContent as AutomationPage).items[0]?.ref).toEqual({
    kind: 'voice_agent',
    id: reception,
  });
});
