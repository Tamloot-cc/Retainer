import type { Tx } from '../db/tx.js';
import { jobConsentUse, jobReviewDigest } from './review.js';
import { wakeFailingJobs } from './state.js';
import { type JobVersion, liveJobStates } from './types.js';

/**
 * The plans that call with a voice agent and act for someone other than the
 * people whose accounts its new version uses: by their own rule, or through a
 * job that is still live, as a one-off's is. A plan can only call with a voice
 * that uses its own member's accounts, so these would stop calling.
 */
export async function plansCallingForOthers(
  tx: Tx,
  workspaceId: string,
  agentId: string,
  owners: string[],
) {
  if (!owners.length) return [];
  const other = (member: ReturnType<Tx>) =>
    tx`exists (select 1 from unnest(${owners}::text[]) owner where owner<>${member})`;
  return tx<{ id: string; name: string }[]>`
    select p.id, v.name from job_plans p
    join job_plan_versions v on v.workspace_id=p.workspace_id and v.id=p.active_version_id
    where p.workspace_id=${workspaceId} and (
      (p.status in ('active','paused') and v.grant_ceiling->'calls'->>'agentId'=${agentId}
        and v.grant_ceiling ? 'triggerMember'
        and ${other(tx`v.grant_ceiling->'triggerMember'->>'userId'`)})
      or exists (select 1 from jobs j where j.workspace_id=p.workspace_id and j.plan_id=p.id
        and j.state=any(${[...liveJobStates]}::text[])
        and j.authority->'calls'->>'agentId'=${agentId}
        and ${other(tx`j.authority->>'principalUserId'`)}))
    order by v.name, p.id`;
}

/**
 * Moves plans and live jobs that call with a voice agent to its new version,
 * in the transaction that publishes it (agent-trust spec 7). Every owner of an
 * account the new version uses has allowed this publication, uses included, so
 * their consent to the plan carries over. A plan for another member keeps its
 * pin, and the call check refuses it.
 */
export async function repinJobVoice(
  tx: Tx,
  workspaceId: string,
  voice: { agentId: string; from: string; to: string; owners: string[] },
) {
  const { agentId, from, to, owners } = voice;
  const reaches = (member: string | null | undefined) => owners.every((owner) => owner === member);
  const versions = await tx<(JobVersion & { owner_user_id: string | null })[]>`
    select v.*, p.owner_user_id from job_plan_versions v
    join job_plans p on p.workspace_id=v.workspace_id and p.id=v.plan_id
    where v.workspace_id=${workspaceId} and p.status<>'archived'
      and v.approved_at is not null and v.withdrawn_at is null
      and v.grant_ceiling->'calls'->>'agentId'=${agentId}
      and v.grant_ceiling->'calls'->>'voiceVersionId'=${from}
    order by v.id for update of v`;
  for (const version of versions) {
    const calls = version.grant_ceiling.calls;
    const member = version.grant_ceiling.triggerMember?.userId ?? version.owner_user_id;
    if (!calls || (member && !reaches(member))) continue;
    const pinned: JobVersion = {
      ...version,
      grant_ceiling: { ...version.grant_ceiling, calls: { ...calls, voiceVersionId: to } },
    };
    const consented = version.consent_digest === jobReviewDigest(version);
    const scope = version.consent_scope;
    await tx`update job_plan_versions set grant_ceiling=${tx.json(pinned.grant_ceiling)},
        consent_digest=${consented ? jobReviewDigest(pinned) : version.consent_digest},
        consent_scope=${
          scope
            ? tx.json({
                ...scope,
                use: scope.use === jobConsentUse(version) ? jobConsentUse(pinned) : scope.use,
              })
            : null
        }
      where workspace_id=${workspaceId} and id=${version.id}`;
  }
  await tx`update jobs set authority=jsonb_set(authority,'{calls,voiceVersionId}',to_jsonb(${to}::text))
    where workspace_id=${workspaceId} and state=any(${[...liveJobStates]}::text[])
      and authority->'calls'->>'agentId'=${agentId}
      and authority->'calls'->>'voiceVersionId'=${from}
      and not exists (select 1 from unnest(${owners}::text[]) owner
        where owner is distinct from authority->>'principalUserId')`;
  const own = await tx<{ id: string }[]>`select id from job_plans
    where workspace_id=${workspaceId} and agent_id=${agentId}`;
  await wakeFailingJobs(tx, workspaceId, [
    ...own.map(({ id }) => id),
    ...versions.map(({ plan_id }) => plan_id),
  ]);
}
