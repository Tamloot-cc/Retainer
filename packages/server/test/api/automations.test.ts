import { randomUUID } from 'node:crypto';
import { RetainerClient, RetainerUnsupportedFeatureError } from '@retainer/sdk';
import type { AutomationPage } from '@retainer/shared';
import { expect, it } from 'vitest';
import { createJobsApi } from '../../src/api/routes/jobs-service.js';
import type { Caller } from '../../src/caller.js';
import { RUNTIME_ROLE } from '../../src/db/client.js';
import { ExtensionCatalog } from '../../src/extensions/catalog.js';
import { Jobs } from '../../src/jobs/service.js';
import { inProcessMcp } from '../../src/mcp/in-process.js';
import { assignCustomerNumber } from '../../src/operator/customer-numbers.js';
import {
  createOrganization,
  setOrganizationMember,
  setWorkspaceMember,
} from '../../src/workspaces/organizations.js';
import { createWorkspace } from '../../src/workspaces/workspaces.js';
import { ORIGIN, startAccountsApp } from '../helpers/accounts.js';
import { startTestApp } from '../helpers/app.js';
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
    if (status !== 'draft') {
      await db.owner`update job_plan_versions set approved_at=now(),approved_by=${db.owner.json(actor)}
        where id=${version}`;
      await db.owner`update job_plans set status=${status},active_version_id=${version} where id=${id}`;
    }
    return { id, version, kind, grant };
  }
  async function job(
    p: Awaited<ReturnType<typeof plan>>,
    principal: string,
    state: 'waiting' | 'failing' | 'done',
  ) {
    const id = randomUUID();
    await db.owner`insert into jobs (id,workspace_id,plan_id,plan_kind,version_id,key_mode,input,state,
      authority,started_by,expires_at,limits,ended_at,state_reason,failing_since)
      values (${id},${ws},${p.id},${p.kind},${p.version},'occurrence','{"private":"NEVER_MATCH"}',
        ${state === 'failing' ? 'waiting' : state},${db.owner.json({ ...p.grant, principalUserId: principal, records: [], tools: [], model: false, trigger: false, scopes: ['read', 'write'], accounts: [] })},${db.owner.json(actor)},
        now()+interval '1 day',${db.owner.json(limits)},case when ${state}='done' then now() end,
        ${state === 'failing' ? 'run_failed' : null},case when ${state}='failing' then now() end)`;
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
  const failing = await job(shared, editor.userId, 'failing');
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
    exceptions: [{ ref: { kind: 'job', id: failing }, attention: ['failing'] }],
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
      attention: expect.arrayContaining(['failing', 'voice_review']),
      counts: { attention: 1 },
      exceptions: [{ ref: { id: failing }, attention: ['failing'] }],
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
  const old = await admin.requestAutomationChange({ ...initial, note: 'Private deletion note' });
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
  expect(
    await db.owner`select note,undo,chat_id from automation_requests where id=${old.requestId}`,
  ).toEqual([{ note: null, undo: null, chat_id: null }]);
  expect(
    await admin.requestAutomationChange({ ...initial, note: 'Private deletion note' }),
  ).toMatchObject({
    title: 'Deleted automation',
    complete: true,
  });
  expect(
    await db.owner`select id from job_plan_versions where workspace_id=${ws} and plan_id=${draft.id}`,
  ).toEqual([]);
});

it('keeps both the Voice proposal and a linked account-owner decision on the same row', async () => {
  const { owner, editor, viewer, client, ws, actor, plan } = await setup('linked-decisions');
  const voice = randomUUID();
  const published = randomUUID();
  const proposal = randomUUID();
  const draft = randomUUID();
  const revision = randomUUID();
  const followUp = await plan('Patient follow-up', 'shared', null, 'active');
  await db.owner`insert into voice_agents(id,workspace_id,name) values (${voice},${ws},'Reception')`;
  await db.owner`insert into voice_agent_versions(id,workspace_id,agent_id,definition,published_by)
    values (${published},${ws},${voice},'{}',${db.owner.json(actor)})`;
  await db.owner`update voice_agents set active_version_id=${published} where id=${voice}`;
  await db.owner`insert into voice_agent_proposals (id,workspace_id,agent_id,base_version_id,definition,proposed_by)
    values (${proposal},${ws},${voice},${published},'{}',${db.owner.json({ type: 'user', id: editor.userId })})`;
  await assignCustomerNumber(db.owner, {
    number: '+12025550179',
    workspace: ws,
    confirmWorkspace: ws,
    agent: voice,
    providerId: `PN${'d'.repeat(32)}`,
  });
  const [line] = await db.owner<
    { id: string }[]
  >`select id from voice_agent_lines where agent_id=${voice}`;
  if (!line) throw new Error('Missing reception line');
  await db.owner`insert into job_triggers(workspace_id,plan_id,status,mode,source_kind,source_spec,key_mode,created_by)
    values (${ws},${followUp.id},'enabled','start','inbound_call',
      ${db.owner.json({ agentId: voice, lineId: line.id, focus: {} })},'record',${db.owner.json(actor)})`;
  await db.owner`insert into job_plan_versions (id,workspace_id,plan_id,number,name,goal,completion_criteria,source,source_digest,
    sdk_version,input_schema,intent_steps,grant_ceiling,limits,created_by,validation,consent_requested_by)
    select ${revision},workspace_id,plan_id,2,'New follow-up',goal,completion_criteria,source,source_digest,sdk_version,input_schema,
      intent_steps,${db.owner.json({ ...followUp.grant, triggerMember: { userId: editor.userId } })},limits,created_by,
      '{"status":"valid"}',${db.owner.json(actor)} from job_plan_versions where id=${followUp.version}`;
  await db.owner`insert into job_drafts (id,workspace_id,plan_id,version_id,prepared_by,member_id,identity,base_version_id,creates_plan)
    values (${draft},${ws},${followUp.id},${revision},${db.owner.json(actor)},${owner.userId},'test',${followUp.version},false)`;

  const editorApi = client(editor);
  const found = await editorApi.listAutomations({ view: 'attention', q: 'patient follow-up' });
  expect(found.attentionCount).toBe(1);
  expect(found.items).toMatchObject([
    {
      ref: { kind: 'voice_agent', id: voice },
      review: { kind: 'voice', proposalId: proposal },
      followUps: [{ planId: followUp.id, review: { draftId: draft, action: 'access' } }],
    },
  ]);
  const limited = await client(viewer).listAutomations({ view: 'attention', q: 'Reception' });
  expect(limited.items[0]?.review).toBeUndefined();
  expect(JSON.stringify(limited)).not.toContain(draft);
  const legacy = await editorApi.listAutomations({ filter: 'attention', q: 'Reception' });
  expect(legacy.items[0]?.review).toMatchObject({ kind: 'voice', proposalId: proposal });
  expect(JSON.stringify(legacy)).not.toContain(draft);

  // A different outbound Voice used by the nested follow-up needs a visible
  // place for its publication decision.
  const callbackVoice = randomUUID();
  const callbackProposal = randomUUID();
  await db.owner`insert into voice_agents (id,workspace_id,name)
    values (${callbackVoice},${ws},'Callback Voice')`;
  await db.owner`insert into voice_agent_proposals (id,workspace_id,agent_id,definition,proposed_by)
    values (${callbackProposal},${ws},${callbackVoice},'{}',${db.owner.json({ type: 'user', id: editor.userId })})`;
  await db.owner`update job_plan_versions set grant_ceiling=${db.owner.json({
    ...followUp.grant,
    calls: { agentId: callbackVoice },
  })} where id=${followUp.version}`;
  const callback = await editorApi.listAutomations({ view: 'attention', q: 'Callback Voice' });
  expect(callback.items).toMatchObject([
    { ref: { kind: 'voice_agent', id: callbackVoice }, review: { proposalId: callbackProposal } },
  ]);

  // An outbound Voice can carry its decision on the same row as the Job.
  await db.owner`update voice_agent_lines set detached_at=now() where id=${line.id}`;
  await db.owner`update job_triggers set status='disabled' where plan_id=${followUp.id}`;
  await db.owner`update job_plan_versions set grant_ceiling=${db.owner.json({
    ...followUp.grant,
    calls: { agentId: voice },
  })} where id=${followUp.version}`;
  const outbound = await editorApi.listAutomations({ view: 'attention', q: 'Patient follow-up' });
  expect(outbound.items).toMatchObject([
    {
      ref: { kind: 'plan', id: followUp.id },
      reviews: [
        { kind: 'voice', proposalId: proposal },
        { kind: 'job', draftId: draft, action: 'access' },
      ],
    },
  ]);

  await db.owner`update voice_agent_proposals set withdrawn_at=now() where id=${proposal}`;
  await db.owner`update job_plan_versions set consent_declined_at=now() where id=${revision}`;
  const after = await editorApi.listAutomations({ view: 'attention', q: 'Patient follow-up' });
  expect(JSON.stringify(after)).not.toContain(draft);
});

it('reports automation usage from the shown plan and the pinned job authority and intents', async () => {
  const { owner, client, ws, plan, job } = await setup('automation-usage');
  const voice = randomUUID();
  await db.owner`insert into voice_agents(id,workspace_id,name) values (${voice},${ws},'Reception')`;
  await db.owner`insert into voice_agent_lines(workspace_id,agent_id,slug) values (${ws},${voice},'usage-incoming')`;
  const outbound = await plan('Outbound schedule', 'shared', null, 'active', voice);
  const agent = await plan('Agent follow-up', 'shared', null, 'active');
  const model = await plan('Typed result', 'shared', null, 'active');
  const both = await plan('Agent and model', 'shared', null, 'active');
  const deterministic = await plan('Deterministic', 'shared', null, 'active');
  const agentStep = { scope: 'batch', operation: 'agent.turn' };
  const modelStep = { scope: 'job', operation: 'model.generate' };
  for (const [target, steps] of [
    [agent, { turn: agentStep }],
    [model, { summarize: modelStep }],
    [both, { turn: agentStep, summarize: modelStep }],
    [deterministic, {}],
  ] as const) {
    await db.owner`update job_plan_versions set intent_steps=${db.owner.json(steps)},
      grant_ceiling=${db.owner.json({ ...target.grant, model: true })} where id=${target.version}`;
  }
  // A pending revision may request new powers, but the active plan still uses its published definition.
  await db.owner`insert into job_plan_versions (workspace_id,plan_id,number,name,description,goal,completion_criteria,
    source,source_digest,sdk_version,input_schema,intent_steps,grant_ceiling,limits,created_by)
    select workspace_id,plan_id,2,name,description,goal,completion_criteria,source,source_digest,sdk_version,
      input_schema,${db.owner.json({ turn: agentStep, summarize: modelStep })},
      ${db.owner.json({ ...outbound.grant, model: true })},limits,created_by
    from job_plan_versions where id=${deterministic.version}`;
  const once = await plan('One-time outbound', 'one_off', owner.userId, 'active', voice);
  const phoneJob = await job(once, owner.userId, 'done');
  // The plan's ceiling is broader than the second job's concrete authority.
  const narrowed = await plan('Narrowed authority', 'one_off', owner.userId, 'active', voice);
  const noPhoneJob = await job(narrowed, owner.userId, 'done');
  await db.owner`update jobs set authority=authority-'calls' where id=${noPhoneJob}`;
  // A new version of the parent does not change the original job's pinned definition.
  const revision = randomUUID();
  await db.owner`insert into job_plan_versions (id,workspace_id,plan_id,number,name,description,goal,completion_criteria,
    source,source_digest,sdk_version,input_schema,intent_steps,grant_ceiling,limits,created_by)
    select ${revision},workspace_id,plan_id,2,name,description,goal,completion_criteria,source,source_digest,sdk_version,
      input_schema,${db.owner.json({ turn: agentStep })},grant_ceiling-'calls',limits,created_by
    from job_plan_versions where id=${once.version}`;
  await db.owner`update job_plans set active_version_id=${revision} where id=${once.id}`;

  const api = client(owner);
  const { items } = await api.listAutomations({ filter: 'all' });
  const byId = new Map(items.map((row) => [row.ref.id, row.usage]));
  expect(byId.get(voice)).toEqual({ phone: true, agent: false, llm: false });
  expect(byId.get(outbound.id)).toEqual({ phone: true, agent: false, llm: false });
  expect(byId.get(agent.id)).toEqual({ phone: false, agent: true, llm: false });
  expect(byId.get(model.id)).toEqual({ phone: false, agent: false, llm: true });
  expect(byId.get(both.id)).toEqual({ phone: false, agent: true, llm: true });
  expect(byId.get(deterministic.id)).toEqual({ phone: false, agent: false, llm: false });
  const completed = await api.listAutomations({ view: 'completed' });
  expect(completed.items.find(({ ref }) => ref.id === phoneJob)?.usage).toEqual({
    phone: true,
    agent: false,
    llm: false,
  });
  expect(completed.items.find(({ ref }) => ref.id === noPhoneJob)?.usage).toEqual({
    phone: false,
    agent: false,
    llm: false,
  });
  const attention = await api.listAutomations({ view: 'attention' });
  expect(attention.items.find(({ ref }) => ref.id === outbound.id)?.usage).toEqual(
    byId.get(outbound.id),
  );
});

it('shows usable automation and observed activity independently of history', async () => {
  const { owner, editor, viewer, client, ws, actor, plan, job } = await setup('workspace-views');
  const manual = await plan('Appointment reminder', 'shared', null, 'active');
  const [task] = await db.owner<
    { id: string }[]
  >`select id from object_types where workspace_id=${ws} and name_singular='task'`;
  if (!task) throw new Error('Missing task object');
  await db.owner`update job_plan_versions set record_action=${db.owner.json({ objectTypeId: task.id })}
    where id=${manual.version}`;
  const followUp = await plan('Patient follow-up', 'shared', null, 'active');
  const waiting = await job(followUp, editor.userId, 'waiting');
  const other = await job(followUp, owner.userId, 'waiting');
  await db.owner`insert into job_runs (workspace_id,job_id,number,state,retry_until,available_at,claimed_at,finished_at,notes_at_claim)
    values (${ws},${waiting},1,'settled',now(),now(),'2026-11-18T10:00:00Z',now(),'{}'),
    (${ws},${other},1,'settled',now(),now(),'2026-11-19T10:00:00Z',now(),'{}')`;
  const paused = await plan('Paused notices', 'shared', null, 'paused');
  await plan('Held intake', 'shared', null, 'paused');
  const off = await plan('Disabled notices', 'shared', null, 'active');
  const blocked = await plan('Blocked notices', 'shared', null, 'active');
  await db.owner`insert into job_triggers (workspace_id,plan_id,status,mode,source_kind,source_spec,key_mode,created_by)
    values (${ws},${off.id},'disabled','start','record_change',
      ${db.owner.json({ kind: 'record_change', objectTypeId: task.id, operation: 'create' })},
      'record',${db.owner.json(actor)}),
    (${ws},${blocked.id},'blocked','start','schedule','{}','occurrence',${db.owner.json(actor)})`;
  const old = await plan('One-time check', 'one_off', editor.userId, 'archived');
  const finished = await job(old, editor.userId, 'done');
  const scheduled = await plan('Scheduled check', 'one_off', editor.userId, 'active');
  const future = await job(scheduled, editor.userId, 'waiting');
  await db.owner`update jobs set start_at=now()+interval '1 hour',start_zone='UTC' where id=${future}`;
  const voice = randomUUID();
  const version = randomUUID();
  await db.owner`insert into voice_agents(id,workspace_id,name) values (${voice},${ws},'Reception without a line')`;
  await db.owner`insert into voice_agent_versions(id,workspace_id,agent_id,definition,published_by)
    values (${version},${ws},${voice},'{}',${db.owner.json(actor)})`;
  await db.owner`update voice_agents set active_version_id=${version} where id=${voice}`;

  const asEditor = client(editor);
  const active = await asEditor.listAutomations({ view: 'active' });
  expect(active.items.map(({ ref }) => ref.id).sort()).toEqual(
    [manual.id, followUp.id, future].sort(),
  );
  expect(active.items.find(({ ref }) => ref.id === manual.id)).toMatchObject({
    state: 'active',
    start: { kind: 'record_action' },
    createdAt: expect.any(String),
  });
  expect(active.items.find(({ ref }) => ref.id === manual.id)?.lastRunAt).toBeUndefined();
  expect(active.items.find(({ ref }) => ref.id === future)).toMatchObject({ state: 'scheduled' });
  expect(active.items.find(({ ref }) => ref.id === future)?.lastRunAt).toBeUndefined();
  expect(active.items.find(({ ref }) => ref.id === followUp.id)).toMatchObject({
    state: 'active',
    activity: { running: 0, waiting: 1 },
    lastRunAt: '2026-11-18T10:00:00+00:00',
  });
  const asViewer = await client(viewer).listAutomations({ view: 'active', q: 'patient' });
  expect(asViewer.items[0]?.activity).toBeUndefined();
  expect(asViewer.items[0]?.lastRunAt).toBeUndefined();
  expect((await asEditor.listAutomations({ view: 'paused' })).items).toHaveLength(2);
  expect(
    (await asEditor.listAutomations({ view: 'paused', q: 'paused notices' })).items,
  ).toMatchObject([{ ref: { id: paused.id } }]);
  expect((await asEditor.listAutomations({ view: 'paused', q: 'absent' })).items).toEqual([]);
  expect((await asEditor.listAutomations({ view: 'off' })).items).toMatchObject([
    { ref: { id: off.id }, state: 'off', start: { kind: 'manual' } },
  ]);
  const viewerOff = await client(viewer).listAutomations({ view: 'off' });
  expect(viewerOff.items[0]?.start).toEqual({ kind: 'manual' });
  const adminOff = await client(owner).listAutomations({ view: 'off' });
  expect(adminOff.items).toMatchObject([
    {
      ref: { id: off.id },
      state: 'off',
      start: { kind: 'record_change', label: 'Task', operation: 'create' },
    },
  ]);
  expect((await asEditor.listAutomations({ view: 'archived' })).items).toMatchObject([
    { ref: { id: finished }, state: 'archived' },
  ]);
  const completed = await asEditor.listAutomations({ view: 'completed' });
  expect(completed.items).toMatchObject([{ ref: { id: finished }, state: 'done' }]);
  expect(completed.attentionCount).toBe(active.attentionCount);
  const attention = await client(owner).listAutomations({ view: 'attention' });
  expect(attention.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        ref: { kind: 'voice_agent', id: voice },
        state: 'unassigned',
        attention: ['assignment'],
      }),
      expect.objectContaining({
        ref: { kind: 'plan', id: blocked.id },
        state: 'blocked',
        attention: ['blocked_trigger'],
      }),
    ]),
  );
  expect(
    (await asEditor.listAutomations({ filter: 'all', q: 'Appointment reminder' })).items[0]?.state,
  ).toBe('ready');
});

it('reports unavailable automation authoring on a real key-mode server', async () => {
  const app = startTestApp(db);
  const { keys } = await app.setupWorkspace(
    { name: 'Key mode compatibility' },
    { admin: { actor: { type: 'user', id: 'admin' }, scopes: ['admin'] } },
  );
  const client = new RetainerClient({
    baseUrl: ORIGIN,
    apiKey: keys.admin,
    fetch: app.inProcessFetch,
  });
  expect((await client.automationCapabilities()).authoring.available).toBe(false);
  await expect(
    client.prepareAutomation({
      intent: 'cancel',
      requestId: randomUUID(),
      expectedRevision: randomUUID(),
      idempotencyKey: randomUUID(),
    }),
  ).rejects.toBeInstanceOf(RetainerUnsupportedFeatureError);
});

it('removes a cancelled shared draft from attention for its author and the admin', async () => {
  const { client, owner, editor } = await setup('cancelled-review');
  const editorApi = client(editor);
  const prepared = await editorApi.prepareAutomation({
    intent: 'create',
    idempotencyKey: randomUUID(),
    candidate: {
      kind: 'shared',
      version: {
        name: 'New notification',
        goal: 'Check the work.',
        completionCriteria: 'The work is checked.',
        source: 'export async function main() {}',
        inputSchema: { type: 'object', additionalProperties: false },
        intentSteps: {},
        grantCeiling: { records: [], tools: [], model: false },
        limits: { maxRuns: 1, maxDays: 1, maxSends: 0 },
      },
    },
  });
  const query = { view: 'attention' } as const;
  const before = await editorApi.listAutomations(query);
  expect(before.attentionCount).toBe(1);
  expect(before.items).toMatchObject([{ setupRequests: [{ requestId: prepared.requestId }] }]);

  await editorApi.prepareAutomation({
    intent: 'cancel',
    requestId: prepared.requestId,
    expectedRevision: prepared.revision,
    idempotencyKey: randomUUID(),
  });
  for (const caller of [editorApi, client(owner)]) {
    expect(await caller.listAutomations(query)).toMatchObject({
      items: [],
      workspaceSetups: [],
      attentionCount: 0,
    });
  }
});

it('pages a deduplicated attention queue and scopes saved setups to their owner', async () => {
  const { owner, editor, viewer, client, ws, actor, plan, job } = await setup('workspace-queue');
  const existing = await plan('Shared handoff', 'shared', null, 'active');
  const failing = await job(existing, editor.userId, 'failing');
  const assigned = await plan('Private patient', 'one_off', owner.userId, 'active');
  const hidden = await job(assigned, owner.userId, 'waiting');
  const question = randomUUID();
  await db.owner`insert into job_questions (id,workspace_id,job_id,recipient_user_id,question)
    values (${question},${ws},${hidden},${editor.userId},'Choose an option')`;
  const linked = randomUUID();
  const standalone = randomUUID();
  const closed = randomUUID();
  await db.owner`insert into automation_requests (id,workspace_id,owner_id,title,origin,intent,revision,target,control,journey)
    values
      (${linked},${ws},${editor.userId},'Private title linked to handoff',${db.owner.json(actor)},'change',${randomUUID()},
        jsonb_build_object('kind','plan','id',${existing.id}::uuid),'{"role":"editor"}',true),
      (${standalone},${ws},${editor.userId},'Unattached setup',${db.owner.json(actor)},'change',${randomUUID()},
        null,'{"role":"editor"}',true),
      (${closed},${ws},${editor.userId},'Closed setup',${db.owner.json(actor)},'change',${randomUUID()},
        null,'{"role":"editor","receipt":{"decision":"approve"}}',true)`;
  const api = client(editor);
  const result: AutomationPage[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.listAutomations({ view: 'attention', limit: 1, cursor });
    result.push(page);
    cursor = page.nextCursor ?? undefined;
  } while (cursor && result.length < 5);
  expect(result).toHaveLength(3);
  expect(result.map((page) => page.attentionCount)).toEqual([3, 3, 3]);
  expect(result.flatMap((page) => page.workspaceSetups)).toMatchObject([{ requestId: standalone }]);
  const ids = result.flatMap((page) => page.items);
  expect(ids.map(({ ref }) => ref.id).sort()).toEqual([existing.id, question].sort());
  expect(ids.find(({ ref }) => ref.id === existing.id)).toMatchObject({
    setupRequests: [{ requestId: linked }],
    exceptions: [{ ref: { id: failing } }],
  });
  const found = await api.listAutomations({ view: 'attention', q: 'private title' });
  expect(found.items.map(({ ref }) => ref.id)).toEqual([existing.id]);
  expect(found.attentionCount).toBe(3);
  expect(JSON.stringify(result)).not.toContain(hidden);
  for (const person of [owner, viewer]) {
    const page = await client(person).listAutomations({ view: 'attention', q: 'private title' });
    expect(page.items).toEqual([]);
    expect(page.workspaceSetups).toEqual([]);
    expect(JSON.stringify(page)).not.toContain(linked);
  }
});

it('counts every attention reason and projects retry controls from the real job authority', async () => {
  const { owner, editor, viewer, client, ws, plan, job } = await setup('structured-attention');
  const shared = await plan('Thirty failing', 'shared', null, 'active');
  const principalJob = await job(shared, editor.userId, 'failing');
  for (let i = 0; i < 29; i++) await job(shared, owner.userId, 'failing');
  for (let i = 0; i < 5; i++) {
    const id = await job(shared, owner.userId, 'waiting');
    await db.owner`insert into job_questions (workspace_id,job_id,recipient_user_id,question)
      values (${ws},${id},${owner.userId},'Which option?')`;
  }
  const row = (await client(owner).listAutomations({ view: 'attention' })).items.find(
    ({ ref }) => ref.id === shared.id,
  );
  expect(row).toMatchObject({
    attentionCounts: { failing: 30, question: 5 },
    activeVersionId: shared.version,
    actions: { retry: { ok: true }, stop: { ok: true } },
  });
  expect(row?.exceptions).toHaveLength(5);

  const writer = client(editor);
  const own = (await writer.listAutomations({ view: 'attention' })).items.find(
    ({ ref }) => ref.id === shared.id,
  );
  expect(own).toMatchObject({
    attentionCounts: { failing: 1 },
    actions: { retry: { ok: false }, stop: { ok: false } },
    exceptions: [{ jobId: principalJob, actions: { retry: { ok: true } } }],
  });
  expect((await writer.jobs({ planId: shared.id })).items).toMatchObject([
    { id: principalJob, actions: { retry: { ok: true } } },
  ]);
  expect((await writer.retryJob(principalJob)).state).toBe('waiting');
  // Its error stays until a run succeeds; the next try is now.
  const { error } = await writer.job(principalJob);
  expect(error).toMatchObject({ code: 'run_failed', nextTryAt: expect.any(String) });
  const foreign = await job(shared, owner.userId, 'failing');
  expect((await writer.jobs({ planId: shared.id })).items.every(({ id }) => id !== foreign)).toBe(
    true,
  );
  await expect(writer.retryJob(foreign)).rejects.toMatchObject({ status: 404 });
  await expect(client(viewer).retryJob(foreign)).rejects.toMatchObject({ status: 403 });
});
