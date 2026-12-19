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
            where action->>'accountOwner'=${memberId})))
      )
    ))
  )`;
}

/** A combined publication can only go live through its own decision. */
export async function combinedAutomationRequest(
  tx: Tx,
  workspaceId: string,
  component: { draftId: string } | { proposalId: string } | { voiceId: string },
) {
  const [request] = await tx<{ id: string; owner_id: string }[]>`
    select id,owner_id from automation_requests
    where workspace_id=${workspaceId} and journey and job_setup->>'combined'='true'
      and ${
        'draftId' in component
          ? tx`job_draft_id=${component.draftId}`
          : 'proposalId' in component
            ? tx`voice_receipt->>'revision'=${component.proposalId}`
            : tx`voice_receipt->>'savedId'=${component.voiceId}
              and exists(select 1 from voice_agent_proposals p
                where p.workspace_id=automation_requests.workspace_id
                  and p.id::text=automation_requests.voice_receipt->>'revision'
                  and p.published_version_id is null and p.withdrawn_at is null)`
      }
      and cancelled_at is null`;
  return request;
}
