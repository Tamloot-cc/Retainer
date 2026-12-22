import { partsLeft, type SetupProgress } from './automation-parts.js';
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

/** An automation request, aliased as a, with a part that is not live yet: `partsLeft` in SQL. */
export const setupLeft = (tx: Tx) =>
  tx`(a.undone_at is null and jsonb_path_exists(a.progress,'$.* ? (@.state != "live")'))`;

/** Who owns the journey request that staged a Voice proposal, aliased as p. */
export const automationProposalOwner = (tx: Tx) => tx`(
  select a.owner_id from automation_requests a where a.workspace_id=p.workspace_id
    and a.journey and a.cancelled_at is null and a.voice_receipt->>'revision'=p.id::text limit 1)`;

/** Until its voice agent is live, a combined publication only goes live through its own decision. */
export async function combinedAutomationRequest(
  tx: Tx,
  workspaceId: string,
  component: { draftId: string } | { voiceId: string },
) {
  const [request] = await tx<{ id: string }[]>`
    select a.id from automation_requests a
    where a.workspace_id=${workspaceId} and ${openCombinedSetup(tx)}
      and a.progress#>>'{voice,state}'<>'live'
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

/** The voice agent's proposal, or the plan's draft or version, behind a request. */
type Published = { proposalId: string } | { draftId: string } | { versionId: string };
const about = (tx: Tx, published: Published) =>
  'proposalId' in published
    ? tx`a.voice_receipt->>'revision'=${published.proposalId}`
    : 'draftId' in published
      ? tx`a.job_draft_id=${published.draftId}`
      : tx`a.job_draft_id in (select id from job_drafts
          where workspace_id=a.workspace_id and version_id=${published.versionId})`;

/**
 * Records the parts of a request that are live now, in the transaction that
 * published them, whoever published them. The checker then goes on with the rest.
 */
export async function recordLiveParts(tx: Tx, workspaceId: string, published: Published) {
  const rows = await tx<
    { id: string; progress: SetupProgress; voice: boolean; plan: boolean; prepared: boolean }[]
  >`select a.id,a.progress,(a.job_draft_id is not null or a.parts ? 'outbound') as prepared,
      exists(select 1 from voice_agent_proposals p where p.workspace_id=a.workspace_id
        and p.id::text=a.voice_receipt->>'revision' and p.published_version_id is not null) as voice,
      exists(select 1 from job_drafts d
        join job_plan_versions v on v.workspace_id=d.workspace_id and v.id=d.version_id
        where d.workspace_id=a.workspace_id and d.id=a.job_draft_id
          and (d.started_job_id is not null or (v.approved_at is not null
            and jsonb_array_length(d.proposed_triggers)<=
              (select count(*) from jsonb_object_keys(d.applied_triggers))))) as plan
    from automation_requests a
    where a.workspace_id=${workspaceId} and a.journey and a.cancelled_at is null
      and ${about(tx, published)} for update of a`;
  for (const { id, progress, prepared, ...live } of rows) {
    const done = partsLeft(progress).filter((part) => part !== 'phone' && live[part]);
    if (!done.length) continue;
    for (const part of done) progress[part] = { state: 'live' };
    // An agent still has to write the plan it only announced.
    for (const part of partsLeft(progress))
      if (progress[part]?.state === 'open' && (part !== 'plan' || prepared))
        progress[part] = { state: 'working' };
    await tx`update automation_requests set progress=${tx.json(progress)},
        advance_at=clock_timestamp()
      where workspace_id=${workspaceId} and id=${id}`;
  }
}

/**
 * Has the checker go on with the request behind this proposal or plan version,
 * if it has anything left to do and someone's yes or a live voice agent to
 * build on. `ownerDecided` wakes only one that waits for
 * an account's owner, and says whether there was one.
 */
export async function wakeSetup(
  tx: Tx,
  workspaceId: string,
  published: Published,
  ownerDecided = false,
) {
  const rows = await tx`update automation_requests a set advance_at=clock_timestamp()
    where a.workspace_id=${workspaceId} and a.journey and a.cancelled_at is null
      and ${about(tx, published)}
      and ${setupLeft(tx)}
      and (a.connection is not null or a.decision is not null or a.progress#>>'{voice,state}'='live')
      ${ownerDecided ? tx`and jsonb_path_exists(a.progress,'$.* ? (@.waitingFor == "owner")')` : tx``}
    returning a.id`;
  return rows.length > 0;
}

/**
 * Records that a voice agent got the number its setup was still to give it, in
 * the transaction that attached it, whoever did. What they do with the number
 * later is theirs. Undo goes on covering the setup if nothing else had changed.
 */
export async function recordNumber(
  tx: Tx,
  workspaceId: string,
  agentId: string,
  impact: { before: string; after: string },
) {
  await tx`update automation_requests a set
      progress=jsonb_set(a.progress,'{phone}','{"state":"live"}'),advance_at=clock_timestamp(),
      undo=case
        when a.undo->>'expectedRevision'=${impact.before} and a.undo ? 'voiceId'
          then jsonb_set(a.undo,'{expectedRevision}',to_jsonb(${impact.after}::text))
        when a.undo#>>'{voice,expectedRevision}'=${impact.before}
          then jsonb_set(a.undo,'{voice,expectedRevision}',to_jsonb(${impact.after}::text))
        else a.undo end
    where a.workspace_id=${workspaceId} and a.journey and a.cancelled_at is null and a.undone_at is null
      and a.voice_receipt->>'savedId'=${agentId} and a.progress#>>'{phone,state}'<>'live'`;
}

/** Setups whose live voice agent still needs a phone number, to answer or to call from, go on. */
export async function wakeNumberWaits(tx: Tx, workspaceId: string) {
  await tx`update automation_requests set advance_at=clock_timestamp()
    where workspace_id=${workspaceId} and journey and cancelled_at is null and undone_at is null
      and progress#>>'{voice,state}'='live'
      and (progress#>>'{phone,state}'<>'live' or progress#>>'{plan,waitingFor}'='phone_number')`;
}
