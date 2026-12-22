import type { Actor, AgentChange, VoiceAgentDefinition } from '@retainer/shared';
import { recentSavedChanges } from '../db/saved-undo.js';
import type { Tx } from '../db/tx.js';
import { liveJobMember } from '../job-runtime/authority.js';
import { jobExternalAccess } from '../job-runtime/calls.js';
import { jobAccess } from '../job-runtime/review.js';
import type { JobVersion } from '../job-runtime/types.js';
import { addsJobPower } from '../jobs/power.js';
import { getSchema } from '../schema/compiled.js';
import { addsVoicePower } from '../voice-agents/power.js';

/** What went live from one request, for the person whose agent did it. */
export type LiveNotice = {
  title: string;
  agent: string;
  workspace: string;
  summary: string;
  /** Whom it contacts and what it changes, in plain words. */
  reach: string[];
  /** First time live, or wider than before. A plain edit is only listed on Home. */
  news: boolean;
  path: string;
};

/** The agent's own name. Its actor also says whom it works for, which the reader knows. */
const agentName = (origin: Actor, person: string | null) => {
  const name = (origin.type === 'agent' ? origin.name : origin.via) || 'Your agent';
  const suffix = ` for ${person}`;
  return person && name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
};
/** Members the runtime may name: the workspace's own. */
const personName = async (tx: Tx, workspaceId: string, userId: string) =>
  (await liveJobMember(tx, workspaceId, userId))?.user_name ?? null;
const decidePath = (slug: string, id: string) =>
  `/app/w/${encodeURIComponent(slug)}/automations/decide/${id}`;

export async function liveNotice(
  tx: Tx,
  workspaceId: string,
  requestId: string,
): Promise<LiveNotice | undefined> {
  const [row] = await tx<
    {
      title: string;
      note: string | null;
      origin: Actor;
      owner_id: string;
      slug: string;
      workspace: string;
      version_id: string | null;
      base_version_id: string | null;
      agent_id: string | null;
      voice: VoiceAgentDefinition | null;
      voice_base: VoiceAgentDefinition | null;
    }[]
  >`select r.title,r.note,r.origin,r.owner_id,w.slug,w.name as workspace,
      case when v.approved_at is not null then d.version_id end as version_id,d.base_version_id,
      case when p.published_version_id is not null then p.agent_id end as agent_id,
      p.definition as voice,b.definition as voice_base
    from automation_requests r join workspaces w on w.id=r.workspace_id
    left join job_drafts d on d.workspace_id=r.workspace_id and d.id=r.job_draft_id
    left join job_plan_versions v on v.workspace_id=d.workspace_id and v.id=d.version_id
    left join voice_agent_proposals p on p.workspace_id=r.workspace_id and p.id::text=r.voice_receipt->>'revision'
    left join voice_agent_versions b on b.workspace_id=p.workspace_id and b.id=p.base_version_id
    where r.workspace_id=${workspaceId} and r.id=${requestId} and r.live_at is not null
      and r.undone_at is null`;
  if (!row) return undefined;
  const reach: string[] = [];
  let summary = row.note ?? '';
  let news = false;
  if (row.agent_id && row.voice) {
    news = !row.voice_base || addsVoicePower(row.voice_base, row.voice);
    const lines = await tx<{ number: string | null }[]>`select n.number
      from voice_agent_lines l left join customer_numbers n on n.workspace_id=l.workspace_id and n.id=l.number_id
      where l.workspace_id=${workspaceId} and l.agent_id=${row.agent_id} and l.detached_at is null
      order by n.number nulls last`;
    for (const { number } of lines)
      reach.push(number ? `Answer calls to ${number}` : 'Answer calls from a web link');
  }
  if (row.version_id) {
    const versions = await tx<JobVersion[]>`select * from job_plan_versions
      where workspace_id=${workspaceId} and id=any(${[row.version_id, row.base_version_id].filter((id) => id !== null)}::uuid[])`;
    const version = versions.find(({ id }) => id === row.version_id);
    const base = versions.find(({ id }) => id === row.base_version_id);
    if (version) {
      summary ||= version.description ?? version.goal;
      news ||= !base || addsJobPower(base, version);
      const access = jobAccess(
        await getSchema(tx, workspaceId),
        version.grant_ceiling,
        undefined,
        await jobExternalAccess(tx, workspaceId, version.grant_ceiling),
      );
      for (const item of access)
        if (
          item.kind !== 'model' &&
          item.kind !== 'calendar_read' &&
          !(item.kind === 'records' && item.actions.every((a) => a === 'read' || a === 'search'))
        )
          reach.push(item.text);
    }
  }
  return {
    title: row.title,
    agent: agentName(row.origin, await personName(tx, workspaceId, row.owner_id)),
    workspace: row.workspace,
    summary: summary || row.title,
    reach,
    news,
    path: decidePath(row.slug, requestId),
  };
}

/** What this person's agents did for them in the last seven days, newest first (agent-trust spec 9). */
export async function recentAutomationChanges(
  tx: Tx,
  workspaceId: string,
  ownerId: string,
): Promise<AgentChange[]> {
  const rows = await tx<
    {
      id: string;
      title: string;
      note: string | null;
      origin: Actor;
      slug: string;
      at: Date;
      live: boolean;
      undoable: boolean;
      undone: boolean;
    }[]
  >`select r.id,r.title,r.note,r.origin,w.slug,coalesce(r.live_at,r.updated_at) as at,
      r.live_at is not null and r.intent not in ('edit','restore') as live,r.undo is not null and r.undone_at is null as undoable,
      r.undone_at is not null as undone
    from automation_requests r join workspaces w on w.id=r.workspace_id
    where r.workspace_id=${workspaceId} and r.owner_id=${ownerId} 
      and (r.connection is not null or r.origin->>'type'='agent' or r.origin ? 'via')
      and (r.live_at is not null or r.undo is not null)
      and (r.cancelled_at is null or r.undo is not null)
      and coalesce(r.live_at,r.updated_at)>now()-interval '7 days'
    order by at desc,r.id limit 50`;
  const saved = await recentSavedChanges(tx, workspaceId, ownerId);
  if (!rows.length && !saved.length) return [];
  const person = await personName(tx, workspaceId, ownerId);
  const [ws] = await tx<{ slug: string }[]>`select slug from workspaces where id=${workspaceId}`;
  const automations = rows.map(
    (row): AgentChange => ({
      kind: 'automation',
      id: row.id,
      title: row.title,
      summary: row.note,
      agent: agentName(row.origin, person),
      at: row.at.toISOString(),
      live: row.live,
      undo: row.undoable ? { id: row.id } : null,
      undone: row.undone,
      path: decidePath(row.slug, row.id),
    }),
  );
  const items = saved.map(
    (row): AgentChange => ({
      kind: row.kind,
      id: row.id,
      title: row.name,
      summary: null,
      agent: agentName(row.actor, person),
      at: row.at.toISOString(),
      live: false,
      change: row.created ? 'created' : row.deleted ? 'deleted' : 'edited',
      undo: row.undone ? null : { id: row.id },
      undone: row.undone,
      path:
        // It exists unless this change deleted it, or created it and was undone.
        row.kind === 'dashboard' && !(row.undone ? row.created : row.deleted)
          ? `/app/w/${encodeURIComponent(ws?.slug ?? '')}/dashboards/${row.item_id}`
          : null,
    }),
  );
  return [...automations, ...items].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 50);
}
