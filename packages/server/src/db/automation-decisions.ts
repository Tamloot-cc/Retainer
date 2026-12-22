import type { Tx } from './tx.js';

/** The request (aliased as a) belongs to the author, a shared-workspace
 * reviewer, or an account owner whose consent was requested. Reuse this
 * predicate when exposing a decision link as well as when opening it.
 */
export function automationDecisionAudience(tx: Tx, memberId: string | null, admin: boolean) {
  if (!memberId) return tx`false`;
  return tx`a.journey and (
    a.owner_id=${memberId} or (a.cancelled_at is null and (
      exists (
        select 1 from job_drafts d
        join job_plans plan on plan.workspace_id=d.workspace_id and plan.id=d.plan_id
        join job_plan_versions v on v.workspace_id=d.workspace_id and v.id=d.version_id
        where d.workspace_id=a.workspace_id and d.id=a.job_draft_id
          and ((${admin} and plan.kind='shared' and d.start_request_id is null)
            or (v.consent_requested_by is not null and v.grant_ceiling->'triggerMember'->>'userId'=${memberId}))
      ) or exists (
        select 1 from voice_agent_proposals p
        where p.workspace_id=a.workspace_id and p.id::text=a.voice_receipt->>'revision'
          and (${admin} or (p.access_requested_by is not null and exists(
            select 1 from jsonb_array_elements(p.definition->'actions') action
            where action->>'accountOwner'=${memberId} or action->'members' @> jsonb_build_array(jsonb_build_object('member',${memberId}::text,'calendar',true)))))
      )
    ))
  )`;
}

/** A phone agent and its after-call plan staged for one decision. The request is aliased as a. */
export const openCombinedSetup = (tx: Tx) =>
  tx`a.journey and a.job_setup->>'combined'='true' and a.cancelled_at is null`;

/** Who owns the journey request that staged a Voice proposal, aliased as p. */
export const automationProposalOwner = (tx: Tx) => tx`(
  select a.owner_id from automation_requests a where a.workspace_id=p.workspace_id
    and a.journey and a.cancelled_at is null and a.voice_receipt->>'revision'=p.id::text limit 1)`;

/** A combined publication can only go live through its own decision. */
export async function combinedAutomationRequest(
  tx: Tx,
  workspaceId: string,
  component: { draftId: string } | { voiceId: string },
) {
  const [request] = await tx<{ id: string }[]>`
    select a.id from automation_requests a
    where a.workspace_id=${workspaceId} and ${openCombinedSetup(tx)}
      and ${
        'draftId' in component
          ? tx`a.job_draft_id=${component.draftId}`
          : tx`a.voice_receipt->>'savedId'=${component.voiceId}
              and exists(select 1 from voice_agent_proposals p
                where p.workspace_id=a.workspace_id and p.id::text=a.voice_receipt->>'revision'
                  and p.published_version_id is null and p.withdrawn_at is null)`
      }`;
  return request;
}

/** The line a combined setup reserved for its voice agent's first number. */
export async function reservedVoiceLine(tx: Tx, workspaceId: string, agentId: string) {
  const [reserved] = await tx<{ line_id: string | null }[]>`
    select d.proposed_triggers->0->'source'->>'lineId' as line_id
    from automation_requests a
    join job_drafts d on d.workspace_id=a.workspace_id and d.id=a.job_draft_id
    join voice_agent_proposals p on p.workspace_id=a.workspace_id and p.id::text=a.voice_receipt->>'revision'
    where a.workspace_id=${workspaceId} and ${openCombinedSetup(tx)}
      and d.cancelled_at is null and p.withdrawn_at is null
      and p.agent_id=${agentId}
      and d.proposed_triggers->0->'source'->>'agentId'=${agentId}`;
  return reserved?.line_id ?? undefined;
}

/**
 * Has the checker try again to take the request behind this plan version live.
 * One that is live with nothing left to do stays as it is: going through it
 * again could take back what a person changed since.
 */
export async function wakeAutomation(
  tx: Tx,
  workspaceId: string,
  versionId: string,
  ownerDecided = false,
) {
  const rows = await tx`update automation_requests a set advance_at=clock_timestamp()
    from job_drafts d where a.workspace_id=${workspaceId} and d.workspace_id=a.workspace_id
      and d.id=a.job_draft_id and d.version_id=${versionId} and a.journey and a.cancelled_at is null
      and (a.connection is not null or a.decision is not null)
      and (a.live_at is null or a.progress is not null)
      and (${!ownerDecided} or a.progress->>'waitingFor'='owner') returning a.id`;
  return rows.length > 0;
}

/** A voice agent went live: its request goes on with the number and the plan that calls with it. */
export async function wakeVoiceParts(tx: Tx, workspaceId: string, proposalId: string) {
  await tx`update automation_requests set advance_at=clock_timestamp(),
      progress=coalesce(progress,'{"state":"working"}'::jsonb)
    where workspace_id=${workspaceId} and voice_receipt->>'revision'=${proposalId}
      and (parts ? 'phone' or (parts ? 'outbound' and job_draft_id is null))
      and cancelled_at is null`;
}
