import type { Tx } from './tx.js';

export type AccessRequest = {
  kind: 'job' | 'voice';
  candidateId: string;
  ownerId: string;
  targetId: string;
  title: string;
  path: string;
};

/** Record the actual missing owners when the publisher asks; retries do not send another email. */
export async function requestAccessNotice(
  tx: Tx,
  workspace: string,
  kind: AccessRequest['kind'],
  candidateId: string,
  owners: string[],
) {
  if (owners.length)
    await tx`insert into automation_access_notices
      ${tx(owners.map((ownerId) => ({ workspace_id: workspace, kind, candidate_id: candidateId, owner_id: ownerId })))} on conflict do nothing`;
}

/** Both Home and the mail worker read only the still-current, undecided owner requests. */
export async function pendingAccessRequests(
  tx: Tx,
  workspace: string,
  ownerId?: string,
  candidate?: Pick<AccessRequest, 'candidateId' | 'kind'>,
) {
  const rows = await tx<
    (Omit<AccessRequest, 'path'> & { request_id: string | null; slug: string })[]
  >`
    with pending as (
      select n.kind,n.candidate_id as "candidateId",n.owner_id as "ownerId",d.plan_id as "targetId",v.name as title,n.created_at,
        (select a.id from automation_requests a where a.workspace_id=n.workspace_id and a.job_draft_id=d.id and a.journey and a.cancelled_at is null limit 1) as request_id
      from automation_access_notices n
      join job_drafts d on d.workspace_id=n.workspace_id and d.id=n.candidate_id
      join job_plans p on p.workspace_id=d.workspace_id and p.id=d.plan_id
      join job_plan_versions v on v.workspace_id=d.workspace_id and v.id=d.version_id
      where n.workspace_id=${workspace} and n.kind='job' and (${!ownerId} or n.owner_id=${ownerId ?? null})
        and (${!candidate} or (n.candidate_id=${candidate?.candidateId ?? null} and n.kind=${candidate?.kind ?? null}))
        and v.consent_requested_by is not null and v.consented_by is null and v.consent_declined_at is null
        and v.withdrawn_at is null and v.approved_at is null and v.validation->>'status'='valid'
        and v.grant_ceiling#>>'{triggerMember,userId}'=n.owner_id::text
        and p.status<>'archived' and p.active_version_id is not distinct from d.base_version_id
        and d.cancelled_at is null and not exists(select 1 from job_drafts successor
          where successor.workspace_id=d.workspace_id and successor.predecessor_id=d.id)
      union all
      select n.kind,n.candidate_id,n.owner_id,p.agent_id,p.definition->>'name',n.created_at,
        (select a.id from automation_requests a where a.workspace_id=n.workspace_id and a.voice_receipt->>'revision'=p.id::text and a.journey and a.cancelled_at is null limit 1)
      from automation_access_notices n
      join voice_agent_proposals p on p.workspace_id=n.workspace_id and p.id=n.candidate_id
      join voice_agents a on a.workspace_id=p.workspace_id and a.id=p.agent_id
      where n.workspace_id=${workspace} and n.kind='voice' and (${!ownerId} or n.owner_id=${ownerId ?? null})
        and (${!candidate} or (n.candidate_id=${candidate?.candidateId ?? null} and n.kind=${candidate?.kind ?? null}))
        and p.access_requested_by is not null and p.withdrawn_at is null and p.published_version_id is null
        and p.base_version_id is not distinct from a.active_version_id and a.pause_reason is distinct from 'archived'
        and not (p.account_decisions ? n.owner_id::text)
    )
    select pending.*,w.slug from pending cross join workspaces w where w.id=${workspace}
      and exists(select 1 from retainer_agent_access(pending."ownerId",${workspace}::uuid,null) m where m.role in ('admin','editor'))
    order by created_at desc,"candidateId","ownerId" limit 100`;
  return rows.map(
    ({ request_id, slug, ...row }): AccessRequest => ({
      ...row,
      path: `/app/w/${encodeURIComponent(slug)}/automations/decide/${request_id ?? (row.kind === 'job' ? `${row.candidateId}?kind=job` : `${row.targetId}?kind=voice&proposal=${row.candidateId}`)}`,
    }),
  );
}
