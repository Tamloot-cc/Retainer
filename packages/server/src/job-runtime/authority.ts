import { WORKSPACE_ROLE_SCOPES, type WorkspaceRole } from '@retainer/shared';
import { ownerConsents, planWaits } from '../db/agent-work.js';
import { lockExtension, lockSchemaShared, lockWhatsAppAuthorization, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { getSchema } from '../schema/compiled.js';
import { lockJobConfiguration, lockPlanRouting } from './delivery.js';
import { assertJobPlanNotStopping, isLiveJob, lockJob, staleLease } from './state.js';
import {
  functionGrant,
  type JobAccountBinding,
  type JobAdmission,
  type JobAuthority,
  type JobCapability,
  type JobGrantCeiling,
  type JobLease,
  type JobOperation,
  type JobView,
} from './types.js';

export const accessLost = (reason: string) => new AppError(409, 'job_authority_lost', reason);

export const accountUnavailable = (tool: string) =>
  new AppError(
    409,
    'account_unavailable',
    `${tool} cannot be used now: its account is disconnected, or its extension is off.`,
  );

export async function lockJobMember(tx: Tx, workspaceId: string, userId: string) {
  // The same lock is taken exclusively by workspace/organization role changes.
  await lockWhatsAppAuthorization(tx, workspaceId, userId);
}

export async function liveJobMember(tx: Tx, workspaceId: string, userId: string) {
  const [row] = await tx<{ role: WorkspaceRole; user_name: string }[]>`
    select role,user_name from retainer_agent_access(${userId}::uuid,${workspaceId}::uuid,null) where role is not null`;
  return row;
}

/** Every member first, then every extension, each in one order, so two callers cannot deadlock. */
export async function lockAuthorities(
  tx: Tx,
  workspaceId: string,
  authorities: Pick<JobAuthority, 'principalUserId' | 'accounts'>[],
) {
  const sorted = (values: string[]) => [...new Set(values)].sort();
  for (const userId of sorted(authorities.map((item) => item.principalUserId)))
    await lockJobMember(tx, workspaceId, userId);
  for (const registration of sorted(
    authorities.flatMap(({ accounts }) => accounts.map((account) => account.registrationId)),
  ))
    await lockExtension(tx, workspaceId, registration, true);
}

export const lockAuthority = (tx: Tx, workspaceId: string, authority: JobAuthority) =>
  lockAuthorities(tx, workspaceId, [authority]);

/**
 * Whether a job can act through an account now: connected, unchanged and with
 * its access granted. `degraded` means a background run failed, not that the
 * account stopped working, so only `needs_reconnect` blocks.
 */
export async function checkJobAccount(
  tx: Tx,
  workspaceId: string,
  binding: JobAccountBinding,
  effect: JobGrantCeiling['tools'][number]['effectClass'],
) {
  const [row] = await tx<{ allowed: boolean }[]>`select
    i.state='active' and i.registration_id=${binding.registrationId}
    and coalesce(i.granted_scopes ? ${effect === 'read' ? 'read' : 'write'},false)
    and (case when ${binding.connectionId}::uuid is null then i.connection_health<>'needs_reconnect'
      else coalesce(c.state='active' and c.health<>'needs_reconnect' and c.generation=${binding.generation}
        and c.owner_id=${binding.ownerId}
        and (not ${effect === 'send' && binding.provider === 'gmail'} or coalesce(c.settings->'gmailCompose'='true'::jsonb,false)),false) end) as allowed
    from extension_installations i left join extension_connections c
      on c.workspace_id=i.workspace_id and c.installation_id=i.id and c.id=${binding.connectionId}
    where i.workspace_id=${workspaceId} and i.id=${binding.installationId}`;
  return row?.allowed === true;
}

export function jobAccountEffect(
  tools: JobGrantCeiling['tools'],
  { registrationId }: JobAccountBinding,
) {
  const effects = tools
    .filter((tool) => tool.registrationId === registrationId)
    .map((tool) => tool.effectClass);
  if (effects.includes('send')) return 'send';
  return effects.includes('write') ? 'write' : 'read';
}

export async function checkLiveAuthority(
  tx: Tx,
  workspaceId: string,
  job: Pick<JobView, 'plan_id' | 'version_id' | 'authority' | 'id'>,
): Promise<JobAdmission> {
  const [version] = await tx<{ available: boolean; agent: string | null }[]>`select
    case when v.definition is not null and exists(select 1 from job_plans p
      where p.workspace_id=v.workspace_id and p.id=v.plan_id and p.kind='agent') then v.name end as agent,
    v.withdrawn_at is null
    and v.approved_at is not null and w.deletion_scheduled_at is null
    and (not ${job.authority.trigger} or (v.consented_by=${job.authority.principalUserId} and v.consented_at is not null and v.consent_withdrawn_at is null)) as available
    from job_plan_versions v join workspaces w on w.id=v.workspace_id
    where v.workspace_id=${workspaceId} and v.plan_id=${job.plan_id} and v.id=${job.version_id}`;
  if (!version?.available)
    throw accessLost('the pinned plan approval or member consent is unavailable');
  const member = await liveJobMember(tx, workspaceId, job.authority.principalUserId);
  if (!member) throw accessLost('the acting member no longer has workspace access');
  const scopes = job.authority.scopes.filter((scope) =>
    WORKSPACE_ROLE_SCOPES[member.role].includes(scope),
  );
  if (scopes.length !== job.authority.scopes.length)
    throw accessLost('the acting member lost an approved scope');
  const accounts: JobAccountBinding[] = [];
  for (const account of job.authority.accounts) {
    if (
      await checkJobAccount(
        tx,
        workspaceId,
        account,
        jobAccountEffect(job.authority.tools, account),
      )
    )
      accounts.push(account);
    else if (!job.authority.optionalAccounts?.includes(account.registrationId))
      throw accessLost('an approved account or tool release is unavailable');
  }
  return {
    // An assignment writes under its agent's name. The ID is the assignment's, as a job's is.
    actor: { type: 'agent', id: job.id, name: version.agent ?? `Job for ${member.user_name}` },
    authority: { ...job.authority, accounts },
    account: null,
    scopes,
    ...(version.agent !== null && { agent: true as const }),
  };
}

/**
 * The job's authority for one capability of its agent, and nothing beside it.
 * The agent's live version must still hold that capability exactly as offered,
 * so an edit, a withdrawn consent or a disconnected account applies at once.
 */
async function capabilityAdmission(
  tx: Tx,
  workspaceId: string,
  admission: JobAdmission,
  capability: JobCapability,
): Promise<JobAdmission> {
  const [live] = await tx`select 1 from jobs j
    join job_plans p on p.workspace_id=j.workspace_id and p.id=j.plan_id
    join voice_agents a on a.workspace_id=p.workspace_id and a.id=p.agent_id and a.pause_reason is null
    join voice_agent_versions v on v.workspace_id=a.workspace_id and v.id=a.active_version_id
    join voice_agent_versions offered on offered.workspace_id=a.workspace_id
      and offered.agent_id=a.id and offered.id=${capability.versionId}
    cross join lateral jsonb_array_elements(v.definition->'actions') now_has
    cross join lateral jsonb_array_elements(offered.definition->'actions') had
    where j.workspace_id=${workspaceId} and j.id=${admission.actor.id}
      and now_has->>'name'=${capability.name} and had->>'name'=${capability.name}
      and now_has - 'description' = had - 'description' and not now_has ? 'channels'
    for share of a`;
  const unavailable = () =>
    new AppError(
      403,
      'job_capability_unavailable',
      `the agent no longer has the capability ${capability.name} as it was offered`,
    );
  if (!live) throw unavailable();
  if (capability.consent && !(await ownerConsents(tx, workspaceId, capability.consent)))
    throw unavailable();
  for (const account of capability.accounts)
    if (
      !(await checkJobAccount(
        tx,
        workspaceId,
        account,
        jobAccountEffect(capability.tools, account),
      ))
    )
      throw unavailable();
  const { calendar: _c, calls: _p, messages: _m, pages: _l, ...rest } = admission.authority;
  return {
    ...admission,
    authority: {
      ...rest,
      records: capability.records,
      tools: capability.tools,
      accounts: capability.accounts,
      ...(capability.calendar && { calendar: capability.calendar }),
      ...(capability.messages && { messages: capability.messages }),
      ...(capability.pages && { pages: capability.pages }),
    },
  };
}

export async function checkOperation(
  tx: Tx,
  workspaceId: string,
  base: JobAdmission,
  op: JobOperation,
): Promise<JobAdmission> {
  const admission = op.capability
    ? await capabilityAdmission(tx, workspaceId, base, op.capability)
    : base;
  const { authority, scopes } = admission;
  if (op.kind === 'record_read' || op.kind === 'record_write') {
    const object = (await getSchema(tx, workspaceId)).visibleObjectIds.includes(op.objectTypeId);
    if (
      object &&
      scopes.includes(op.kind === 'record_write' ? 'write' : 'read') &&
      // An agent has no grant per object type: its member's scopes and its tool list decide.
      (admission.agent ||
        authority.records.some(
          (grant) => grant.operation === op.operation && grant.objectTypeId === op.objectTypeId,
        ))
    )
      return admission;
  } else if (op.kind === 'agent_tool') {
    if (admission.agent && scopes.includes(op.effect)) return admission;
  } else if (op.kind === 'calendar_read') {
    if (authority.calendar === true && scopes.includes('read')) return admission;
  } else if (op.kind === 'whatsapp') {
    if ((admission.agent || authority.messages) && scopes.includes('write')) return admission;
  } else if (op.kind === 'call') {
    if ((admission.agent || authority.calls) && scopes.includes('write')) return admission;
  } else if (op.kind === 'page_link') {
    if (authority.pages?.includes(op.page) && scopes.includes('write')) return admission;
  } else if (op.kind === 'tool') {
    const tool = authority.tools.find((grant) => grant.operation === op.operation);
    const account =
      tool && authority.accounts.find((binding) => binding.registrationId === tool.registrationId);
    if (tool && account && scopes.includes(tool.effectClass === 'read' ? 'read' : 'write'))
      return { ...admission, account };
    if (tool && !account && authority.optionalAccounts?.includes(tool.registrationId))
      throw accountUnavailable(op.operation);
  } else if (op.kind === 'function') {
    // An agent's code is its own: whether it exports the function is checked where it is called.
    if (admission.agent || authority.functions?.includes(functionGrant(op))) return admission;
  } else if (
    ((op.kind === 'model' && admission.agent) ||
      ((op.kind === 'model' || (op.kind === 'agent_call' && op.operation === 'agent.turn')) &&
        authority.model)) &&
    scopes.includes('read')
  ) {
    return admission;
  }
  throw new AppError(
    403,
    'job_operation_forbidden',
    'the approved job grant does not include this operation',
  );
}

/** Lock grant dependencies before callers take CRM locks. The final gate must run after them. */
export async function lockJobAdmission(
  tx: Tx,
  lease: JobLease,
  options?: { settleChild: boolean },
) {
  await lockSchemaShared(tx, lease.workspaceId);
  const [candidate] = await tx<
    { authority: JobAuthority; agent_id: string | null }[]
  >`select coalesce(r.authority,j.authority) as authority,
      case when j.plan_kind='agent' then j.plan_id end as agent_id
    from jobs j left join job_runs r on r.workspace_id=j.workspace_id and r.job_id=j.id
      and r.id=${lease.runId}
    where j.workspace_id=${lease.workspaceId} and j.id=${lease.jobId}`;
  if (!candidate) throw staleLease();
  await lockAuthority(tx, lease.workspaceId, candidate.authority);
  await lockJobConfiguration(tx, lease.workspaceId);
  // A child receipt may wake the assignment. Take routing before the parent job.
  if (options?.settleChild && candidate.agent_id)
    await lockPlanRouting(tx, lease.workspaceId, candidate.agent_id);
}

/** Stable for the transaction only after `lockJobConfiguration`. */
async function planPaused(tx: Tx, workspaceId: string, planId: string) {
  const [row] = await tx`select 1 from job_plans p where p.workspace_id=${workspaceId}
    and p.id=${planId} and ${planWaits(tx, tx`p`)}`;
  return !!row;
}

export async function admitJob(
  tx: Tx,
  lease: JobLease,
  operation?: JobOperation,
): Promise<JobAdmission> {
  await lockJobAdmission(tx, lease);
  // Withdrawal shares this version row with all approvals and admissions.
  await tx`select 1 from job_plan_versions v join jobs j on j.workspace_id=v.workspace_id
    left join job_runs line on line.workspace_id=j.workspace_id and line.id=${lease.runId}
      and line.kind='call'
    where j.workspace_id=${lease.workspaceId} and j.id=${lease.jobId}
      and v.id=coalesce(line.version_id,j.version_id) for share of v`;
  const job = await lockJob(tx, lease.workspaceId, lease.jobId);
  if (!job || !isLiveJob(job.state)) throw staleLease();
  // An agent can pause itself mid-run, as when a change to the schema broke it.
  if (await assertJobPlanNotStopping(tx, lease.workspaceId, job.plan_id)) throw staleLease();
  // A call goes on past the assignment's last day: what is asked for on the line still counts.
  const [run] = await tx<{ version_id: string | null; authority: JobAuthority | null }[]>`
    select version_id,authority from job_runs where workspace_id=${lease.workspaceId}
    and job_id=${lease.jobId} and id=${lease.runId} and fence=${lease.fence}::bigint and state='leased'
    and effects_until>clock_timestamp() and lease_until>clock_timestamp()
    and (kind='call' or ${job.expires_at}>clock_timestamp() or final_reason='time_limit') for update`;
  if (!run) throw staleLease();
  // A pause fences the runs, and leaves the call that is on: it only stops having effects.
  if (run.authority && (await planPaused(tx, lease.workspaceId, job.plan_id)))
    throw new AppError(409, 'agent_paused', 'the agent was paused during the call');
  const bound =
    run.authority && run.version_id
      ? { ...job, authority: run.authority, version_id: run.version_id }
      : job;
  const authority = await checkLiveAuthority(tx, lease.workspaceId, bound);
  return operation ? checkOperation(tx, lease.workspaceId, authority, operation) : authority;
}
