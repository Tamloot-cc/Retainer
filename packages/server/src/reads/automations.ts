import type {
  AutomationItem,
  AutomationPage,
  AutomationSetupSummary,
  automationListInput,
} from '@retainer/shared';
import { z } from 'zod';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { stampSchema } from '../db/pagination.js';
import { inWorkspace, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { admitCaller } from '../extension-runtime/admission.js';
import { jobStartStatus, startWindow } from '../job-runtime/start-time.js';
import { SEND_REFUSALS } from '../job-runtime/types.js';
import { lockPerson } from '../memory/profiles.js';
import { getSchema } from '../schema/compiled.js';
import { accountLabels, admin, editor, jobVisible, member, planRows } from './jobs.js';

type Input = z.output<typeof automationListInput>;
export type AutomationAvailability = {
  jobs: boolean;
  calling: boolean;
  phone?: boolean;
  web?: boolean;
  chat: boolean;
};
const cursorSchema = z.tuple([z.number().int().min(0).max(3), stampSchema, z.string(), z.uuid()]);

function readCursor(raw: string | undefined) {
  if (!raw) return undefined;
  const cursor = cursorSchema.safeParse(parseCursor(raw));
  if (!cursor.success)
    throw new AppError(400, 'invalid_cursor', 'pass nextCursor from the previous page');
  return cursor.data;
}

function parseCursor(raw: string): unknown {
  try {
    return JSON.parse(Buffer.from(raw, 'base64url').toString());
  } catch {
    return undefined;
  }
}

/** Both the workspace and the Voice settings reuse the same permitted work. */
export async function listAutomations(
  sql: Sql,
  caller: Caller,
  availability: AutomationAvailability,
  input: Input,
  voiceId?: string,
): Promise<AutomationPage> {
  const { filter, q, limit, cursor } = input;
  const jobsAvailable = availability.jobs && !caller.staff;
  const canPublishVoice =
    !caller.agent &&
    caller.actor.type === 'user' &&
    (caller.scopes.includes('admin') || caller.scopes.includes('write'));
  const boundary = readCursor(cursor);
  const unavailable = (['jobs', 'calling', 'chat'] as const).filter(
    (key) => !(key === 'jobs' ? jobsAvailable : availability[key]),
  );
  if (filter === 'setups' && !voiceId) return listSetups(sql, caller, input, unavailable);
  const rows = await inWorkspace(
    sql,
    caller.workspaceId,
    async (tx) => {
      if (jobsAvailable) await lockSchemaShared(tx, caller.workspaceId);
      await admitCaller(tx, caller);
      const visibleObjects = jobsAvailable
        ? (await getSchema(tx, caller.workspaceId)).visibleObjectIds
        : [];
      const canReviewVoice = tx`${canPublishVoice} and (
        ${caller.scopes.includes('admin')} or proposal.proposed_by->>'id'=${caller.actor.id}
        or (proposal.access_requested_by is not null and proposal.account_decisions->${caller.userId ?? ''}::text is null
          and proposal.definition->'actions' @> jsonb_build_array(jsonb_build_object('accountOwner',${caller.userId ?? ''}::text)))
      )`;
      const canReviewJob = tx`${admin(caller)} or ${editor(caller)} and (
        d.member_id=${member(caller)} or (draft.consent_requested_by is not null
          and draft.consented_by is null and draft.consent_declined_at is null
          and draft.grant_ceiling#>>'{triggerMember,userId}'=${member(caller)}))`;
      return tx<
        {
          kind: AutomationItem['ref']['kind'];
          id: string;
          name: string | null;
          description: string | null;
          label: string | null;
          state: AutomationItem['state'];
          start: AutomationItem['start'];
          attention: AutomationItem['attention'];
          exceptions: AutomationItem['exceptions'];
          counts: AutomationItem['counts'] | null;
          follow_ups: AutomationItem['followUps'] | null;
          setup_request_id: string | null;
          review: AutomationItem['review'] | null;
          priority: number;
          stamp: string;
        }[]
      >`with
      ${jobCandidates(tx, caller, jobsAvailable, visibleObjects)},
      voice_proposals as (
        select v.id as agent_id, max(proposal.created_at) as changed_at,
          max(proposal.created_at) filter (where ${canReviewVoice}) as review_at
        from voice_agents v join voice_agent_proposals proposal
          on proposal.workspace_id=v.workspace_id and proposal.agent_id=v.id
          and proposal.published_version_id is null and proposal.withdrawn_at is null
          and proposal.base_version_id is not distinct from v.active_version_id
        where v.workspace_id=${caller.workspaceId}
        group by v.id
      ),
      job_groups as (
        select j.plan_id, count(*) filter (where j.ended_at is null)::int as active_count,
          bool_or(j.state in ('running','waiting')) as ongoing,
          count(*) filter (where cardinality(j.attention)>0)::int as attention_count,
          max(j.changed_at) as changed_at,
          bool_or(${match(tx, q, tx`j.label`)}) as record_match
        from visible_jobs j group by j.plan_id
      ),
      ranked_exceptions as (
        select j.*,row_number() over (partition by j.plan_id order by j.changed_at desc,j.id desc) as rank
        from visible_jobs j where cardinality(j.attention)>0
      ),
      exception_groups as (
        select j.plan_id,jsonb_agg(jsonb_build_object(
          'ref',jsonb_build_object('kind',case when j.question_id is null then 'job' else 'question' end,
            'id',coalesce(j.question_id,j.id)),
          'recordLabel',j.label,'attention',j.attention) order by j.rank) as items
        from ranked_exceptions j where j.rank<=5 group by j.plan_id
      ),
      exception_reasons as (
        select j.plan_id,array_agg(distinct reason order by reason) as reasons
        from ranked_exceptions j cross join lateral unnest(j.attention) reason
        group by j.plan_id
      ),
      trigger_groups as (
        select t.plan_id, bool_or(t.status='blocked') as blocked,
          max(t.updated_at) as changed_at,
          (array_agg(jsonb_strip_nulls(jsonb_build_object(
              'kind',t.source_kind,'label',o.label_singular,'operation',t.source_spec->>'operation',
              'at',case when t.status='enabled' and p.status='active' then t.next_tick_at end))
            order by (t.status='enabled') desc,t.created_at,t.id)
            filter (where t.mode='start'))[1] as start,
          bool_or(t.status='enabled' and t.mode='start') as active
        from job_triggers t join visible_plans p on p.id=t.plan_id
        left join object_types o on o.workspace_id=t.workspace_id and o.id::text=t.source_spec->>'objectTypeId'
          and o.id=any(${visibleObjects}::uuid[])
        where t.workspace_id=${caller.workspaceId} and (t.status='enabled' or
          t.status='blocked' and (${admin(caller)} or p.owner_user_id=${member(caller)}))
        group by t.plan_id
      ),
      job_rows as (
        select 'job'::text as kind,j.id,j.name,j.description,j.label,j.state,
          jsonb_strip_nulls(jsonb_build_object('kind','once',
            'at',coalesce(j.next_check,j.start_at),
            'timeZone',case when j.next_check is null then j.start_zone end,
            'missed',case when j.missed_start then true end)) as start,
          j.attention,
          '[]'::jsonb as exceptions,null::jsonb as counts,
          j.state in ('running','waiting','scheduled','queued') as active,
          j.changed_at,j.ended_at,j.voice_id,false as record_match
        from visible_jobs j
        where ${
          filter === 'completed'
            ? tx`j.ended_at is not null`
            : tx`j.plan_kind='one_off' or j.ended_at is null and not exists
              (select 1 from visible_plans p where p.id=j.plan_id and p.status<>'archived')`
        }
      ),
      plan_rows as (
        select 'plan'::text as kind,p.id,p.name,p.description,null::text as label,
          case when p.status<>'active' then p.status
            when coalesce(t.active,false) or coalesce(g.active_count,0)>0 then 'active' else 'ready' end as state,
          coalesce(t.start, case when p.record_action is not null then
            jsonb_strip_nulls(jsonb_build_object('kind','record_action','label',o.label_singular))
            else '{"kind":"manual"}'::jsonb end) as start,
          array_remove(array[
            case when p.status='active' and voice.pause_reason<>'admin' then 'voice_blocked' end,
            case when p.paused_reason='failures' and p.status='paused' then 'failure_pause' end,
            case when coalesce(t.blocked,false) or p.feed_error is not null and ${admin(caller)} then 'blocked_trigger' end,
            case when p.status<>'archived' and exists (
              select 1 from job_plan_versions draft
              left join job_drafts d on d.workspace_id=draft.workspace_id and d.version_id=draft.id
              where draft.workspace_id=${caller.workspaceId} and draft.plan_id=p.id
                and draft.validation->>'status'='valid' and draft.approved_at is null and draft.withdrawn_at is null
                and draft.created_at>=coalesce((select created_at from job_plan_versions where id=p.active_version_id),'-infinity')
                and (d.id is null or (not exists (select 1 from job_drafts successor where successor.workspace_id=d.workspace_id and successor.predecessor_id=d.id) and d.cancelled_at is null
                  and d.base_version_id is not distinct from p.active_version_id))
                and (${canReviewJob} or (d.id is null and ${editor(caller)}
                  and draft.grant_ceiling#>>'{triggerMember,userId}'=${member(caller)}))
            ) then 'review' end
          ],null) || coalesce(er.reasons,'{}'::text[]) as attention,
          coalesce(ex.items,'[]'::jsonb) as exceptions,
          case when ${admin(caller)} or p.owner_user_id=${member(caller)} then
            jsonb_build_object('active',coalesce(g.active_count,0),'attention',coalesce(g.attention_count,0)) end as counts,
          p.status='active' and (coalesce(t.active,false) or coalesce(g.ongoing,false)) as active,
          greatest(p.updated_at,p.version_created_at,g.changed_at,t.changed_at) as changed_at,
          null::timestamptz as ended_at, p.grant_ceiling#>>'{calls,agentId}' as voice_id,
          coalesce(g.record_match,false) as record_match
        from visible_plans p
        left join job_groups g on g.plan_id=p.id
        left join voice_agents voice on voice.workspace_id=${caller.workspaceId}
          and voice.id::text=p.grant_ceiling#>>'{calls,agentId}'
        left join trigger_groups t on t.plan_id=p.id
        left join object_types o on o.workspace_id=${caller.workspaceId}
          and o.id::text=p.record_action->>'objectTypeId' and o.id=any(${visibleObjects}::uuid[])
        left join exception_groups ex on ex.plan_id=p.id and p.status<>'archived'
        left join exception_reasons er on er.plan_id=p.id and p.status<>'archived'
      ),
      follow_up_plans as (
        select distinct on (p.id) p.id as plan_id,a.id as agent_id,t.status,
          l.detached_at is null and n.unassigned_at is null and n.id is not null as attached,
          jsonb_build_object('planId',p.id,'name',p.name,'goal',v.goal,'line',n.number,
            'member',m.user_name,'accounts',coalesce(jsonb_path_query_array(accounts.accounts,'$[*].label'),'[]'::jsonb),
            'lastJobOutcome',latest.outcome,'attention',p.attention,
            'state',case when t.status<>'enabled' then t.status
              when p.state='paused' then 'paused' else 'active' end) as detail
        from plan_rows p join visible_plans v on v.id=p.id
        join job_triggers t on t.workspace_id=${caller.workspaceId} and t.plan_id=p.id
          and t.source_kind='inbound_call'
        join voice_agents a on a.workspace_id=t.workspace_id and a.id::text=t.source_spec->>'agentId'
        left join voice_agent_lines l on l.workspace_id=t.workspace_id and l.id::text=t.source_spec->>'lineId'
        left join customer_numbers n on n.workspace_id=l.workspace_id and n.id=l.number_id
        left join lateral retainer_agent_access((v.grant_ceiling#>>'{triggerMember,userId}')::uuid,
          t.workspace_id,null) m on m.role is not null
        left join lateral (${accountLabels(
          tx,
          tx`t.workspace_id`,
          tx`v.grant_ceiling#>'{triggerMember,accounts}'`,
          tx`${admin(caller)} or v.grant_ceiling#>>'{triggerMember,userId}'=${caller.userId ?? null}`,
        )}) accounts on ${!!voiceId}
        left join lateral (
          select outcome from visible_jobs where plan_id=p.id and ended_at is not null
          order by ended_at desc,id desc limit 1
        ) latest on true
        where p.state<>'archived' and (t.status='enabled' or ${admin(caller)})
        order by p.id,(t.status='enabled') desc,t.created_at desc,t.id desc
      ),
      -- Only an enabled follow-up on a visible answering line is nested on the main list.
      nested_follow_ups as (
        select f.agent_id,jsonb_agg(f.detail order by p.name,p.id) as items,array_agg(f.plan_id) as plan_ids,
          max(p.changed_at) as changed_at,bool_or(p.active) as active,
          bool_or(cardinality(p.attention)>0) as attention,bool_or(p.record_match or
            ${match(tx, q, tx`p.name`, tx`p.description`)}) as record_match
        from follow_up_plans f join plan_rows p on p.id=f.plan_id
        where f.status='enabled' and f.attached group by f.agent_id
      ),
      work_rows as (
        select * from job_rows
        union all select p.* from plan_rows p where ${filter !== 'completed'} and (${!!voiceId}
          or not exists (select 1 from nested_follow_ups n where p.id=any(n.plan_ids)))
      ),
      -- History counts as use. For one publication decision prefer a reusable
      -- plan, then a live job, with a stable tie-break before search and paging.
      voice_uses as (
        select distinct on (voice_id) voice_id,kind,id,
          ended_at is null and state<>'archived' as can_review
        from work_rows where voice_id is not null
        order by voice_id,can_review desc,(kind='plan') desc,id
      ),
      voices as (
        select v.id,v.name,v.pause_reason,v.active_version_id,lines.incoming,lines.live,
          greatest(v.updated_at,lines.changed_at,proposals.changed_at) as changed_at,
          proposals.review_at,u.kind as carrier_kind,u.id as carrier_id,
          lines.incoming or u.voice_id is null
            or (proposals.review_at is not null and not u.can_review) as standalone
        from voice_agents v
        cross join lateral (
          select count(*)>0 as incoming,max(l.created_at) as changed_at,
            coalesce(bool_or(l.slug is not null and ${!!availability.web}
              or n.id is not null and ${!!availability.phone}), false) as live
          from voice_agent_lines l left join customer_numbers n on n.workspace_id=l.workspace_id and n.id=l.number_id
          where l.workspace_id=v.workspace_id and l.agent_id=v.id and l.detached_at is null
            and (l.slug is not null or n.id is not null and n.unassigned_at is null)
        ) lines
        left join voice_proposals proposals on proposals.agent_id=v.id
        left join voice_uses u on u.voice_id=v.id::text
        where v.workspace_id=${caller.workspaceId} and ${filter !== 'completed'}
          and not (v.pause_reason is not distinct from 'admin' and v.active_version_id is null
            and not lines.incoming and proposals.changed_at is null)
      ),
      voice_rows as (
        select 'voice_agent'::text as kind,v.id,v.name,null::text as description,null::text as label,
          case when v.pause_reason='archived' then 'archived'
            when v.pause_reason is not null then 'paused'
            when v.active_version_id is null then 'awaiting_publication'
            when v.live then 'active' else 'ready' end as state,
          jsonb_build_object('kind',case when v.incoming then 'incoming' else 'voice' end) as start,
          array_remove(array[
            case when v.pause_reason not in ('admin','archived') and ${caller.scopes.includes('admin')} then 'voice_blocked' end,
            case when follow.attention then 'follow_up' end
          ],null) as attention,
          '[]'::jsonb as exceptions,null::jsonb as counts,
          (v.active_version_id is not null and v.pause_reason is null and v.live)
            or coalesce(follow.active,false) as active,
          greatest(v.changed_at,follow.changed_at) as changed_at,null::timestamptz as ended_at,
          null::text as voice_id,coalesce(follow.record_match,false) as record_match,v.review_at,
          follow.items as follow_ups
        from voices v left join nested_follow_ups follow on follow.agent_id=v.id where v.standalone
      ),
      question_rows as (
        select 'question'::text as kind,q.id,null::text as name,null::text as description,
          null::text as label,'needs_you'::text as state,'{"kind":"review"}'::jsonb as start,
          array['question'] as attention,'[]'::jsonb as exceptions,null::jsonb as counts,
          false as active,q.created_at as changed_at,null::timestamptz as ended_at,
          null::text as voice_id,false as record_match
        from assigned_questions q where not exists (select 1 from visible_jobs j where j.id=q.job_id)
      ),
      candidates as (
        select w.*,v.review_at,${
          voiceId
            ? tx`case when f.agent_id::text=${voiceId} then jsonb_build_array(f.detail) end`
            : tx`null::jsonb`
        } as follow_ups
        from work_rows w
        left join voices v on not v.standalone and v.carrier_kind=w.kind and v.carrier_id=w.id
        ${voiceId ? tx`left join follow_up_plans f on w.kind='plan' and f.plan_id=w.id` : tx``}
        union all select * from voice_rows where ${!voiceId}
        union all select q.*,null,null from question_rows q where ${filter !== 'completed' && !voiceId}
      ),
      reviewed as (
        select *,case when review_at is null then attention else array_append(attention,'voice_review') end as reasons,
          coalesce(ended_at,greatest(changed_at,review_at)) as stamp
        from candidates
      ),
      ordered as (
        select *, case when ${filter === 'completed'} then 0
          when cardinality(reasons)>0 then 3 when active then 2 when ended_at is null then 1 else 0 end as priority
        from reviewed
        where ${filter === 'attention' ? tx`cardinality(reasons)>0` : filter === 'active' ? tx`active` : tx`true`}
          and ${voiceId ? tx`(voice_id=${voiceId} or follow_ups is not null)` : tx`true`}
          and (record_match or ${match(tx, q, tx`name`, tx`description`, tx`label`)})
      )
      select kind,id,name,description,label,state,start,reasons as attention,exceptions,counts,follow_ups,priority,stamp::text,
        (select a.id ${setupSources(tx, caller)}
          and ${setupMatches(tx, tx`r.kind`, tx`r.id`)}
          order by a.updated_at desc,a.id desc limit 1) as setup_request_id,
        coalesce(
          (select jsonb_build_object('kind','voice','id',v.id,'proposalId',proposal.id)
            from voice_agent_proposals proposal join voice_agents v
              on v.workspace_id=proposal.workspace_id and v.id=proposal.agent_id
            where v.workspace_id=${caller.workspaceId} and ${canReviewVoice}
              and v.id::text=case when r.kind='voice_agent' then r.id::text else r.voice_id end
              and proposal.published_version_id is null and proposal.withdrawn_at is null
              and proposal.base_version_id is not distinct from v.active_version_id
              and r.review_at is not null
            order by proposal.created_at desc,proposal.id desc limit 1),
          (select jsonb_build_object('kind','job','draftId',d.id)
            from job_drafts d join job_plan_versions draft on draft.workspace_id=d.workspace_id and draft.id=d.version_id
              join job_plans p on p.workspace_id=d.workspace_id and p.id=d.plan_id
            where p.workspace_id=${caller.workspaceId} and p.status<>'archived' and ${canReviewJob}
              and (r.kind='plan' and p.id=r.id or r.kind='voice_agent' and exists (
                select 1 from job_triggers t where t.workspace_id=p.workspace_id and t.plan_id=p.id
                  and t.status='enabled' and t.source_kind='inbound_call' and t.source_spec->>'agentId'=r.id::text))
              and d.start_request_id is null and not exists (select 1 from job_drafts successor where successor.workspace_id=d.workspace_id and successor.predecessor_id=d.id) and d.cancelled_at is null
              and d.base_version_id is not distinct from p.active_version_id
              and draft.approved_at is null and draft.withdrawn_at is null
            order by draft.created_at desc,d.id desc limit 1)
        ) as review
      from ordered r
      where ${
        boundary
          ? tx`(priority,stamp,kind,id)<(${boundary[0]}::int,${boundary[1]}::timestamptz,${boundary[2]},${boundary[3]}::uuid)`
          : tx`true`
      }
      order by priority desc,stamp desc,kind desc,id desc limit ${limit + 1}`;
    },
    member(caller) ?? undefined,
  );
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items: items.map(
      ({
        kind,
        id,
        name,
        description,
        label,
        state,
        start,
        attention,
        exceptions,
        counts,
        follow_ups,
        setup_request_id,
        review,
      }) => ({
        ref: { kind, id },
        name,
        description,
        recordLabel: label,
        state,
        start,
        attention,
        exceptions,
        ...(counts ? { counts } : {}),
        ...(follow_ups ? { followUps: follow_ups } : {}),
        ...(setup_request_id && { setupRequestId: setup_request_id }),
        ...(review && { review }),
      }),
    ),
    nextCursor:
      rows.length > limit && last
        ? Buffer.from(JSON.stringify([last.priority, last.stamp, last.kind, last.id])).toString(
            'base64url',
          )
        : null,
    unavailable,
  };
}

/** Whether a setup made or edits this resource: `voice` is its Voice draft, `d` its Job draft. */
export function setupMatches(tx: Tx, kind: ReturnType<Tx>, id: ReturnType<Tx>) {
  return tx`(a.target=jsonb_build_object('kind',${kind},'id',${id}) or
    (${kind}='voice_agent' and coalesce(a.voice_receipt,voice.receipt)->>'savedId'=${id}::text) or
    (${kind}='plan' and d.plan_id=${id}) or (${kind}='job' and d.started_job_id=${id}))`;
}

function setupSources(tx: Tx, caller: Caller) {
  const owner =
    caller.staff || caller.apiKey || caller.agent?.task ? null : (caller.person?.id ?? null);
  return tx`from automation_requests a
    left join feature_build_drafts voice on voice.workspace_id=a.workspace_id and voice.id=a.voice_draft_id
    left join voice_agent_proposals pr on pr.workspace_id=a.workspace_id and pr.id::text=coalesce(a.voice_receipt,voice.receipt)->>'revision'
    left join job_drafts d on d.workspace_id=a.workspace_id and d.id=a.job_draft_id
    left join job_plan_versions v on v.workspace_id=d.workspace_id and v.id=d.version_id
    where a.workspace_id=${caller.workspaceId} and a.owner_id=${owner} and a.cancelled_at is null
      and (a.voice_draft_id is not null or a.job_draft_id is not null or a.bulk_review_id is not null)
      and (
        exists (select 1 from job_bulk_reviews br where br.workspace_id=a.workspace_id and br.id=a.bulk_review_id and br.receipt is null)
        or (a.voice_draft_id is not null and (pr.published_version_id is null or (a.job_setup is not null and a.job_draft_id is null)))
        or (a.job_draft_id is not null and d.started_job_id is null
          and (v.approved_at is null or jsonb_array_length(d.proposed_triggers) >
            (select count(*) from jsonb_object_keys(d.applied_triggers))))
      )`;
}

async function listSetups(
  sql: Sql,
  caller: Caller,
  { q, limit, cursor }: Input,
  unavailable: AutomationPage['unavailable'],
): Promise<AutomationPage> {
  if (!caller.person || caller.apiKey || caller.staff || caller.agent?.task)
    return { items: [], setups: [], nextCursor: null, unavailable };
  const boundary = readCursor(cursor);
  if (boundary && boundary[2] !== 'setup')
    throw new AppError(400, 'invalid_cursor', 'pass nextCursor from the setup list');
  return inWorkspace(sql, caller.workspaceId, async (tx) => {
    await admitCaller(tx, caller);
    await lockPerson(tx, caller);
    const rows = await tx<
      (AutomationSetupSummary & { stamp: string })[]
    >`select a.id as "requestId",a.revision,a.title,
      coalesce(a.target,case when pr.agent_id is not null then jsonb_build_object('kind','voice_agent','id',pr.agent_id)
        when d.plan_id is not null then jsonb_build_object('kind','plan','id',d.plan_id) end) as target,
      '/app/w/'||(select slug from workspaces where id=a.workspace_id)||'/automations?setup='||a.id as "statusPath",
      case when a.voice_draft_id is not null and pr.published_version_id is null
        then case when pr.id is null then 'Review the Voice draft' else 'Review publication' end
        when a.job_draft_id is null then 'Continue the Job step'
        when v.validation->>'status'='pending' then 'Checking Job draft'
        when v.approved_at is not null then 'Review activation'
        else 'Review the Job draft' end as next,
      a.updated_at::text as stamp
      ${setupSources(tx, caller)} and ${match(tx, q, tx`a.title`)}
      ${boundary ? tx`and (a.updated_at,a.id)<(${boundary[1]}::timestamptz,${boundary[3]}::uuid)` : tx``}
      order by a.updated_at desc,a.id desc limit ${limit + 1}`;
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: [],
      setups: page.map(({ stamp: _, ...rest }) => rest),
      unavailable,
      nextCursor:
        rows.length > limit && last
          ? Buffer.from(JSON.stringify([0, last.stamp, 'setup', last.requestId])).toString(
              'base64url',
            )
          : null,
    };
  });
}

function match(tx: Tx, query: string | undefined, ...columns: ReturnType<Tx>[]) {
  if (!query) return tx`true`;
  return tx`(${columns.map(
    (column, i) => tx`${i ? tx`or` : tx``} strpos(lower(coalesce(${column},'')),lower(${query}))>0`,
  )})`;
}

function jobCandidates(tx: Tx, caller: Caller, available: boolean, visibleObjects: string[]) {
  return tx`visible_plans as materialized (
    ${planRows(tx, caller)} and p.kind='shared' and ${available}
  ),
  assigned_questions as materialized (
    select distinct on (q.job_id) q.id,q.job_id,q.created_at from job_questions q
    where q.workspace_id=${caller.workspaceId} and q.recipient_user_id=${member(caller)}
      and q.closed_at is null and ${available}
    order by q.job_id,q.created_at desc,q.id desc
  ),
  visible_jobs as materialized (
    select j.id,j.plan_id,j.plan_kind,v.name,v.description,r.label,j.outcome,
      case when timing.status='missed_start' then 'expired' else coalesce(timing.status,j.state) end as state,
      case when timing.status='missed_start' then j.start_at+${startWindow(tx)}
        else j.ended_at end as ended_at,
      j.start_at,j.start_zone,timing.status='missed_start' as missed_start,
      case when j.state in ('waiting','needs_you') and timing.status is null then j.timer_at end as next_check,
      q.id as question_id,j.authority#>>'{calls,agentId}' as voice_id,
      greatest(j.started_at,j.ended_at,q.created_at,recent.finished_at) as changed_at,
      array_remove(array[
        case when q.id is not null then 'question' end,
        case when j.state='stuck' and timing.status is distinct from 'missed_start' then 'stuck' end,
        case when timing.status='missed_start' and j.missed_start_acknowledged_at is null
          and ${editor(caller)} and j.authority->>'principalUserId'=${member(caller)} then 'missed_start' end,
        case when j.ended_at is null and timing.status is distinct from 'missed_start'
          and voice.pause_reason<>'admin' then 'voice_blocked' end,
        case when j.ended_at is null and ${editor(caller)}
          and j.authority->>'principalUserId'=${member(caller)}
          and j.send_count<(j.limits->>'maxSends')::int and exists (
          select 1 from job_actions a where a.workspace_id=j.workspace_id and a.job_id=j.id
            and a.status='unknown' and a.effect_class='send'
            and not exists (select 1 from job_actions retry where retry.workspace_id=a.workspace_id and retry.retry_of=a.id
              and not (retry.status='failed' and retry.dispatch_state='reserved'
                and retry.error_code=any(${SEND_REFUSALS}::text[])))
        ) then 'external_action' end
      ],null) as attention
    from jobs j join job_plan_versions v on v.workspace_id=j.workspace_id and v.id=j.version_id
    cross join lateral (select ${jobStartStatus(tx)} as status) timing
    left join records r on r.workspace_id=j.workspace_id and r.id=j.focus_record_id
      and r.deleted_at is null and r.object_type_id=any(${visibleObjects}::uuid[])
    left join assigned_questions q on q.job_id=j.id
    left join voice_agents voice on voice.workspace_id=j.workspace_id and voice.id::text=j.authority#>>'{calls,agentId}'
    left join lateral (
      select max(finished_at) as finished_at from job_runs where workspace_id=j.workspace_id and job_id=j.id
    ) recent on true
    where j.workspace_id=${caller.workspaceId} and ${jobVisible(tx, caller)} and ${available}
  )`;
}
