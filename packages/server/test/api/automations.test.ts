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

async function setup(slug: string) {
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
    const email = `${role}@${slug}.example.test`;
    const person = await app.signIn({ email, name: role, sub: `${slug}-${role}` });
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
    slug,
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
    const grant = {
      records: [],
      tools: [],
      model: false,
      ...(voiceId && { calls: { agentId: voiceId } }),
    };
    await db.owner`insert into job_plan_versions (id,workspace_id,plan_id,number,name,description,goal,
      completion_criteria,source,source_digest,sdk_version,input_schema,intent_steps,grant_ceiling,limits,created_by)
      values (${version},${ws},${id},1,${name},'Shared description','Goal','Done','SECRET_SOURCE','digest','2',
        '{}'::jsonb,'{}'::jsonb,${db.owner.json(grant)},${db.owner.json(limits)},${db.owner.json(actor)})`;
    if (status !== 'draft')
      await db.owner`update job_plans set status=${status},active_version_id=${version} where id=${id}`;
    return { id, version, kind, grant };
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
        ${state},${db.owner.json({ ...p.grant, principalUserId: principal, records: [], tools: [], model: false })},${db.owner.json(actor)},
        now()+interval '1 day',${db.owner.json(limits)},case when ${state}='done' then now() end)`;
    return id;
  }
  async function propose(voice: string) {
    await db.owner`insert into voice_agent_proposals(workspace_id,agent_id,definition,proposed_by)
      values (${ws},${voice},'{}',${db.owner.json(actor)})`;
  }
  return { sql, jobs, owner, editor, viewer, client, ws, actor, limits, plan, job, propose };
}

it('groups only permitted work before search, counts, sorting and keyset pagination', async () => {
  const { sql, jobs, owner, editor, viewer, client, ws, actor, limits, plan, job, propose } =
    await setup('automations-tests');
  const voice = randomUUID(),
    reception = randomUUID(),
    spare = randomUUID();
  await db.owner`insert into voice_agents (id,workspace_id,name) values
    (${voice},${ws},'Outreach Voice'),(${reception},${ws},'Reception'),(${spare},${ws},'Do not match % unless literal')`;
  await db.owner`insert into voice_agent_lines (workspace_id,agent_id,slug) values (${ws},${reception},'public-link')`;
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

  // A grouped exception and a voice decision coexist, even across attention pages.
  await propose(voice);
  await propose(spare);
  const admin = client(owner);
  const pending = await admin.listAutomations({ filter: 'attention', limit: 1 });
  expect(pending.items).toMatchObject([{ ref: { id: spare }, attention: ['voice_review'] }]);
  expect(pending.nextCursor).not.toBeNull();
  const more = await admin.listAutomations({
    filter: 'attention',
    limit: 1,
    cursor: pending.nextCursor ?? '',
  });
  expect(more.items).toMatchObject([
    {
      ref: { id: shared.id },
      attention: expect.arrayContaining(['stuck', 'voice_review']),
      counts: { attention: 1 },
      exceptions: [{ ref: { id: stuck }, attention: ['stuck'] }],
    },
  ]);
  expect(more.nextCursor).toBeNull();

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

it('keeps historical uses nested unless the caller can act on a current proposal', async () => {
  const { owner, editor, viewer, client, ws, actor, plan, job, propose } = await setup('history');
  const admin = client(owner);
  const voice = randomUUID();
  await db.owner`insert into voice_agents (id,workspace_id,name) values (${voice},${ws},'Outbound')`;
  const once = await plan('Call Dana', 'one_off', editor.userId, 'active', voice);
  const done = await job(once, editor.userId, 'done');
  for (const caller of [admin, client(editor)]) {
    expect((await caller.listAutomations()).items).toMatchObject([
      { ref: { id: done }, attention: [] },
    ]);
    expect((await caller.listAutomations({ q: 'Outbound' })).items).toEqual([]);
  }
  // The viewer cannot see the private job, so the voice is unused for them.
  expect((await client(viewer).listAutomations()).items).toMatchObject([
    { ref: { id: voice }, attention: [] },
  ]);

  await propose(voice);
  const live = await job(
    await plan('Call again', 'one_off', editor.userId, 'active', voice),
    editor.userId,
    'waiting',
  );
  expect((await admin.listAutomations({ filter: 'attention' })).items).toMatchObject([
    { ref: { id: live }, attention: ['voice_review'] },
  ]);
  await db.owner`update jobs set state='done',ended_at=now() where id=${live}`;
  const fallback = { ref: { kind: 'voice_agent', id: voice }, attention: ['voice_review'] };
  expect((await admin.listAutomations({ filter: 'attention' })).items).toMatchObject([fallback]);
  expect((await client(editor).listAutomations({ q: 'Outbound' })).items).toEqual([]);
  const archived = await plan('Past campaign', 'shared', null, 'archived', voice);
  await propose(voice);
  expect((await admin.listAutomations()).items).toMatchObject([
    fallback,
    { ref: { id: archived.id }, attention: [] },
    { ref: { id: live }, attention: [] },
    { ref: { id: done }, attention: [] },
  ]);
  expect((await admin.listAutomations({ filter: 'attention' })).items).toMatchObject([fallback]);
  expect((await admin.listAutomations({ filter: 'completed' })).items).toMatchObject([
    { ref: { id: live }, attention: [] },
    { ref: { id: done }, attention: [] },
  ]);
  for (const caller of [client(editor), client(viewer)]) {
    expect((await caller.listAutomations({ filter: 'attention' })).items).toEqual([]);
    expect((await caller.listAutomations({ q: 'Outbound' })).items).toEqual([]);
  }

  // A new active version makes both proposals stale.
  const version = randomUUID();
  await db.owner`insert into voice_agent_versions(id,workspace_id,agent_id,definition,published_by)
    values (${version},${ws},${voice},'{}',${db.owner.json(actor)})`;
  await db.owner`update voice_agents set active_version_id=${version} where id=${voice}`;
  expect((await admin.listAutomations({ filter: 'attention' })).items).toEqual([]);
  expect((await admin.listAutomations({ q: 'Outbound' })).items).toEqual([]);

  const privatePlan = await plan('Private check', 'one_off', editor.userId, 'active');
  const privateRef = { kind: 'plan', id: privatePlan.id } as const;
  expect((await admin.getAutomation(privateRef)).controls).toEqual([]);
  expect((await client(editor).getAutomation(privateRef)).controls).toMatchObject([
    { action: 'archive' },
  ]);
});

it('shows one publication decision per voice across jobs, reusable plans and answering lines', async () => {
  const { owner, editor, viewer, client, ws, plan, job, propose } = await setup('carriers');
  const admin = client(owner);
  const voice = randomUUID();
  await db.owner`insert into voice_agents (id,workspace_id,name) values (${voice},${ws},'Outreach')`;
  await propose(voice);
  const once = await plan('Call now', 'one_off', editor.userId, 'active', voice);
  const first = await job(once, editor.userId, 'waiting');
  const another = await plan('Call later', 'one_off', editor.userId, 'active', voice);
  const second = await job(another, editor.userId, 'waiting');
  const winner = first.localeCompare(second) < 0 ? first : second;
  async function expectReview(id: string) {
    expect((await admin.listAutomations({ filter: 'attention' })).items).toMatchObject([
      { ref: { id }, attention: ['voice_review'] },
    ]);
    const all = (await admin.listAutomations()).items;
    expect(
      all.filter((item) => item.attention.includes('voice_review')).map((item) => item.ref.id),
    ).toEqual([id]);
    expect(all.some((item) => item.ref.id === voice)).toBe(id === voice);
  }
  await expectReview(winner);
  await db.owner`update jobs set state='done',ended_at=now() where id=${winner}`;
  await expectReview(winner === first ? second : first);
  const a = await plan('Campaign A', 'shared', null, 'active', voice);
  const b = await plan('Campaign B', 'shared', null, 'active', voice);
  await expectReview(a.id.localeCompare(b.id) < 0 ? a.id : b.id);
  expect((await admin.voiceUsedBy(voice)).items.map(({ ref }) => ref.id).sort()).toEqual(
    [first, second, a.id, b.id].sort(),
  );
  expect((await admin.listAutomations({ filter: 'attention', q: 'Call' })).items).toEqual([]);
  expect((await admin.listAutomations({ filter: 'active' })).items).toMatchObject([
    { ref: { id: winner === first ? second : first }, attention: [] },
  ]);
  for (const caller of [client(editor), client(viewer)]) {
    expect((await caller.listAutomations({ filter: 'attention' })).items).toEqual([]);
    expect((await caller.listAutomations({ q: 'Outreach' })).items).toEqual([]);
  }
  await db.owner`insert into voice_agent_lines (workspace_id,agent_id,slug)
    values (${ws},${voice},'incoming')`;
  await expectReview(voice);
  expect((await client(viewer).listAutomations({ q: 'Outreach' })).items).toMatchObject([
    { ref: { id: voice }, start: { kind: 'incoming' }, attention: [] },
  ]);
});

it('binds destructive reviews to an exact inventory and keeps a minimal retry receipt after deletion', async () => {
  const { client, owner, editor, ws, plan } = await setup('automation-purge-review');
  const admin = client(owner);
  const draft = await plan('Temporary plan', 'shared', null, 'draft');
  const target = { kind: 'plan', id: draft.id } as const;
  const inspect = async () => {
    const detail = await admin.getAutomation(target);
    return {
      target,
      component: { kind: 'plan' as const },
      action: 'delete' as const,
      expectedRevision: detail.revision,
      idempotencyKey: randomUUID(),
    };
  };
  const initial = await inspect();
  const old = await admin.requestAutomationChange(initial);
  expect(old.change?.impact.inventory).toMatchObject({ versions: 1 });
  await expect(client(editor).requestAutomationChange(initial)).rejects.toMatchObject({
    status: 403,
  });
  await expect(client(editor).getAutomationStatus(old.requestId)).rejects.toMatchObject({
    status: 404,
  });
  await db.owner`insert into job_plan_versions (workspace_id,plan_id,number,name,goal,completion_criteria,
    source,source_digest,sdk_version,input_schema,intent_steps,grant_ceiling,limits,created_by)
    select workspace_id,plan_id,2,'A second draft',goal,completion_criteria,source,source_digest,
      sdk_version,input_schema,intent_steps,grant_ceiling,limits,created_by
    from job_plan_versions where workspace_id=${ws} and id=${draft.version}`;
  if (!old.change) throw new Error('Missing deletion review');
  const oldDecision = {
    decision: 'approve',
    expectedRevision: old.revision,
    impact: old.change.digest,
    irreversible: true,
    idempotencyKey: randomUUID(),
  } as const;
  await expect(admin.decideAutomationChange(old.requestId, oldDecision)).rejects.toMatchObject({
    status: 409,
    code: 'automation_impact_changed',
  });
  const current = await admin.requestAutomationChange(await inspect());
  if (!current.change) throw new Error('Missing current deletion review');
  expect(current.change.impact.inventory).toMatchObject({ versions: 2 });
  const decision = {
    ...oldDecision,
    expectedRevision: current.revision,
    impact: current.change.digest,
    idempotencyKey: randomUUID(),
  };
  const { irreversible, ...unconfirmed } = decision;
  expect(irreversible).toBe(true);
  await expect(admin.decideAutomationChange(current.requestId, unconfirmed)).rejects.toMatchObject({
    status: 422,
    code: 'automation_choice_required',
  });
  const done = await admin.decideAutomationChange(current.requestId, decision);
  expect(done).toMatchObject({ state: 'deleted', irreversible: true });
  expect(await admin.decideAutomationChange(current.requestId, decision)).toEqual(done);
  await expect(admin.getAutomation(target)).rejects.toMatchObject({ status: 404 });
  expect(await admin.getAutomationStatus(old.requestId)).toMatchObject({
    title: 'Deleted automation',
    complete: true,
  });
  expect(await admin.requestAutomationChange(initial)).toMatchObject({
    title: 'Deleted automation',
    complete: true,
  });
  expect(
    await db.owner`select id from job_plan_versions where workspace_id=${ws} and plan_id=${draft.id}`,
  ).toEqual([]);
});
