import type {
  AutomationItem,
  AutomationPage,
  AutomationSetupSummary,
  AutomationWorkspaceSetup,
  automationListInput,
} from '@retainer/shared';
import { z } from 'zod';
import type { Caller } from '../caller.js';
import {
  automationDecisionAudience,
  openCombinedSetup,
  setupLeft,
} from '../db/automation-decisions.js';
import type { Sql } from '../db/client.js';
import { stampSchema } from '../db/pagination.js';
import { inWorkspace, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { admitCaller } from '../extension-runtime/admission.js';
import { jobControlRole } from '../job-runtime/review.js';
import { jobStartStatus, startWindow } from '../job-runtime/start-time.js';
import { nextTry } from '../job-runtime/state.js';
import { SEND_REFUSALS } from '../job-runtime/types.js';
import { lockPerson } from '../memory/profiles.js';
import { getSchema } from '../schema/compiled.js';
import { automationChannels, automationFollowing } from './automation-overview.js';
import {
  accountLabels,
  admin,
  editor,
  type JobRow,
  jobRows,
  jobVisible,
  member,
  notAvailable,
  planActions,
  planRows,
  retryActions,
} from './jobs.js';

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
  const { view, q, limit, cursor } = input;
  const filter = view ?? input.filter;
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
  const [{ page: rows, attention_count }] = await inWorkspace(
    sql,
    caller.workspaceId,
    async (tx) => {
      if (jobsAvailable) await lockSchemaShared(tx, caller.workspaceId);
      await admitCaller(tx, caller);
      if (view && setupOwner(caller)) await lockPerson(tx, caller);
      const visibleObjects = jobsAvailable
        ? (await getSchema(tx, caller.workspaceId)).visibleObjectIds
        : [];
      const canReviewVoice = tx`${canPublishVoice} and (
        ${caller.scopes.includes('admin')} or proposal.proposed_by->>'id'=${caller.actor.id}
        or exists (select 1 from automation_requests a where a.workspace_id=proposal.workspace_id
          and a.journey and a.cancelled_at is null and a.owner_id=${setupOwner(caller)}
          and a.voice_receipt->>'revision'=proposal.id::text)
        or (proposal.access_requested_by is not null and proposal.account_decisions->${caller.userId ?? ''}::text is null
          and (proposal.definition->'actions' @> jsonb_build_array(jsonb_build_object('accountOwner',${caller.userId ?? ''}::text)) or proposal.definition->'actions' @> jsonb_build_array(jsonb_build_object('members',jsonb_build_array(jsonb_build_object('member',${caller.userId ?? ''}::text,'calendar',true))))))
      )`;
      const reviewingJobAccess = tx`(${editor(caller)} and draft.consent_requested_by is not null
        and draft.consented_by is null and draft.consent_declined_at is null
        and draft.grant_ceiling#>>'{triggerMember,userId}'=${member(caller)})`;
      type ListRow = {
        kind: AutomationItem['ref']['kind'];
        usage: AutomationItem['usage'];
        id: string;
        name: string | null;
        description: string | null;
        label: string | null;
        state: AutomationItem['state'];
        start: AutomationItem['start'];
        attention: AutomationItem['attention'];
        exceptions: AutomationItem['exceptions'];
        counts: AutomationItem['counts'] | null;
        attention_counts: AutomationItem['attentionCounts'] | null;
        active_version_id: string | null;
        plan_status: string | null;
        actions: AutomationItem['actions'];
        follow_ups: AutomationItem['followUps'] | null;
        setup_request_id: string | null;
        voice_review: Extract<AutomationItem['review'], { kind: 'voice' }> | null;
        job_review: Extract<AutomationItem['review'], { kind: 'job' }> | null;
        setup_requests: AutomationWorkspaceSetup[] | null;
        activity: AutomationItem['activity'] | null;
        channels?: AutomationItem['channels'];
        following?: AutomationItem['following'];
        created_at: string | null;
        last_run_at: string | null;
        last_conversation_at: string | null;
        priority: number;
        stamp: string;
      };
      const result = await tx<
        [
          {
            page: (
              | ListRow
              | {
                  kind: 'setup';
                  setup: AutomationWorkspaceSetup;
                  id: string;
                  priority: number;
                  stamp: string;
                }
            )[];
            attention_count: number;
          },
        ]
      >`with
      ${jobCandidates(tx, caller, jobsAvailable, visibleObjects, !!view)},
      job_review_candidates as (
        select p.id as plan_id,d.id as draft_id,draft.created_at,
          draft.validation->>'status'='valid' and draft.created_at>=coalesce(
            (select created_at from job_plan_versions where id=p.active_version_id),'-infinity') as needs_review,
          coalesce(${!!view} and ${reviewingJobAccess} and d.member_id is distinct from ${member(caller)},false) as review_access,
          case when d.id is not null and d.start_request_id is null then
            jsonb_build_object('kind','job','draftId',d.id) || coalesce(
              (select jsonb_build_object('requestId',a.id) from automation_requests a where a.workspace_id=d.workspace_id and a.job_draft_id=d.id and a.cancelled_at is null
                and ${automationDecisionAudience(tx, setupOwner(caller), admin(caller))} order by a.created_at desc limit 1),'{}'::jsonb) ||
            case when ${!!view} and ${reviewingJobAccess} and d.member_id is distinct from ${member(caller)}
              then '{"action":"access"}'::jsonb else '{}'::jsonb end
          end as review
        from visible_plans p join job_plan_versions draft on draft.workspace_id=${caller.workspaceId} and draft.plan_id=p.id
        left join job_drafts d on d.workspace_id=draft.workspace_id and d.version_id=draft.id
        where p.status<>'archived' and draft.approved_at is null and draft.withdrawn_at is null
          and (d.id is null or (d.cancelled_at is null and d.base_version_id is not distinct from p.active_version_id
            and not exists (select 1 from job_drafts successor where successor.workspace_id=d.workspace_id and successor.predecessor_id=d.id)))
          and (${admin(caller)} or ${editor(caller)} and (
            d.member_id=${member(caller)} or ${reviewingJobAccess} or
            d.id is null and draft.grant_ceiling#>>'{triggerMember,userId}'=${member(caller)}
          ))
      ),
      job_reviews as (
        select plan_id,bool_or(needs_review) as needs_review,
          (array_agg(review order by review_access desc,created_at desc,draft_id desc)
            filter (where review is not null))[1] as review
        from job_review_candidates group by plan_id
      ),
      voice_proposals as (
        select v.id as agent_id, max(proposal.created_at) as changed_at,
          max(proposal.created_at) filter (where ${canReviewVoice}) as review_at
        from voice_agents v join voice_agent_proposals proposal
          on proposal.workspace_id=v.workspace_id and proposal.agent_id=v.id
          and proposal.published_version_id is null and proposal.withdrawn_at is null
          and proposal.base_version_id is not distinct from v.active_version_id
        where v.workspace_id=${caller.workspaceId} and (not ${!!view} or v.pause_reason is distinct from 'archived')
        group by v.id
      ),
      job_groups as (
        select j.plan_id, count(*) filter (where j.ended_at is null)::int as active_count,
          bool_or(j.state in ('running','waiting')) as ongoing,
          count(*) filter (where j.ended_at is null and j.executing)::int as running_count,
          count(*) filter (where j.ended_at is null and j.state='waiting')::int as waiting_count,
          max(j.last_run_at) as last_run_at,
          (array_agg(j.outcome order by j.ended_at desc,j.id desc)
            filter (where j.ended_at is not null))[1] as last_outcome,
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
          'recordLabel',j.label,'attention',j.attention,'jobId',j.id) order by j.rank) as items
        from ranked_exceptions j where j.rank<=5 group by j.plan_id
      ),
      exception_reasons as (
        select j.plan_id,array_agg(distinct reason order by reason) as reasons
        from ranked_exceptions j cross join lateral unnest(j.attention) reason
        group by j.plan_id
      ),
      reason_counts as (
        select plan_id,jsonb_object_agg(reason,n) as counts
        from (select j.plan_id,reason,count(*)::int as n from ranked_exceptions j
          cross join lateral unnest(j.attention) reason group by j.plan_id,reason) groups
        group by plan_id
      ),
      start_rules as (
        select t.*,(t.status='enabled' or (t.status='blocked' or ${!!view} and t.status='disabled') and
          (${admin(caller)} or p.owner_user_id=${member(caller)})) as visible,
          t.status='enabled' and (not ${!!view} or t.source_kind<>'inbound_call' or
            (${!!availability.phone} and a.active_version_id is not null and a.pause_reason is null
             and l.detached_at is null and n.id is not null and n.unassigned_at is null))
            and (not ${!!view} or p.feed_error is null or t.source_kind='schedule') as usable
        from job_triggers t join visible_plans p on p.id=t.plan_id
        left join voice_agent_lines l on l.workspace_id=t.workspace_id and t.source_kind='inbound_call'
          and l.id::text=t.source_spec->>'lineId' and l.agent_id::text=t.source_spec->>'agentId'
        left join voice_agents a on a.workspace_id=l.workspace_id and a.id=l.agent_id
        left join customer_numbers n on n.workspace_id=l.workspace_id and n.id=l.number_id
        where t.workspace_id=${caller.workspaceId}
      ),
      trigger_groups as (
        select t.plan_id,
          bool_or(t.status='blocked' and t.visible) as blocked,
          bool_or(t.status='blocked' and t.mode='start') as start_blocked,
          bool_or(t.mode='start') as has_start,
          bool_or(t.status='enabled' and not t.usable) as unavailable,
          max(t.updated_at) filter (where t.visible) as changed_at,
          (array_agg(jsonb_strip_nulls(jsonb_build_object(
              'kind',t.source_kind,'label',o.label_singular,'operation',t.source_spec->>'operation',
              'at',case when t.usable and p.status='active' then t.next_tick_at end))
            order by t.usable desc,(t.status='enabled') desc,t.created_at,t.id)
            filter (where t.mode='start' and t.visible))[1] as start,
          bool_or(t.usable and t.mode='start') as active
        from start_rules t join visible_plans p on p.id=t.plan_id
        left join object_types o on o.workspace_id=t.workspace_id and o.id::text=t.source_spec->>'objectTypeId'
          and o.id=any(${visibleObjects}::uuid[])
        where ${!!view} or t.visible
        group by t.plan_id
      ),
      job_rows as (
        select 'job'::text as kind,j.id,j.name,j.description,j.label,
          case when ${!!view} and j.plan_kind='one_off' and ${filter !== 'completed'} and j.plan_status='archived' then 'archived'
            when ${!!view} and j.ended_at is null and j.voice_blocked then 'blocked'
            when ${!!view} and j.state='running' and not j.executing then 'queued'
            else j.state end as state,
          jsonb_strip_nulls(jsonb_build_object('kind','once',
            'at',coalesce(j.next_check,j.start_at),
            'timeZone',case when j.next_check is null then j.start_zone end,
            'missed',case when j.missed_start then true end)) as start,
          j.attention,
          '[]'::jsonb as exceptions,null::jsonb as counts,
          j.state in ('running','waiting','scheduled','queued') and
            (not ${!!view} or not j.voice_blocked and (j.plan_kind<>'one_off' or j.plan_status<>'archived')) as active,
          j.changed_at,j.ended_at,j.voice_id,false as record_match,
          j.created_at,j.last_run_at,null::timestamptz as last_conversation_at,null::jsonb as activity,
          j.plan_kind<>'one_off' and (j.ended_at is not null or exists (
            select 1 from visible_plans p where p.id=j.plan_id and p.status<>'archived'
          )) as history_only,null::jsonb as usage
        from visible_jobs j
        where ${
          view
            ? tx`true`
            : filter === 'completed'
              ? tx`j.ended_at is not null`
              : tx`j.plan_kind='one_off' or j.ended_at is null and not exists
              (select 1 from visible_plans p where p.id=j.plan_id and p.status<>'archived')`
        }
      ),
      plan_rows as (
        select 'plan'::text as kind,p.id,p.name,p.description,null::text as label,
          case when p.status<>'active' then p.status
            when ${!!view} then case when not publication.approved then 'draft' when usage.usable then 'active'
              when usage.blocked then 'blocked' else 'off' end
            when coalesce(t.active,false) or coalesce(g.active_count,0)>0 then 'active' else 'ready' end as state,
          coalesce(case when ${!!view} and o.id is not null and not coalesce(t.active,false) then
            jsonb_build_object('kind','record_action','label',o.label_singular) end,
            t.start, case when p.record_action is not null then
            jsonb_strip_nulls(jsonb_build_object('kind','record_action','label',o.label_singular))
            else '{"kind":"manual"}'::jsonb end) as start,
          array_remove(array[
            case when p.status='active' and (voice.pause_reason<>'admin' or ${!!view} and outbound.blocked)
              then 'voice_blocked' end,
            case when p.paused_reason='failures' and p.status='paused' then 'failure_pause' end,
            case when coalesce(t.blocked,false) or p.feed_error is not null and ${admin(caller)} then 'blocked_trigger' end,
            case when ${!!view} and p.status='active' and t.unavailable and p.feed_error is null then 'unavailable' end,
            case when ${!!view} and reviews.review is not null and
              (p.status='draft' or p.status='active' and not publication.approved)
              or reviews.needs_review then 'review' end
          ],null) || coalesce(er.reasons,'{}'::text[]) as attention,
          coalesce(ex.items,'[]'::jsonb) as exceptions,
          case when ${admin(caller)} or p.owner_user_id=${member(caller)} then
            jsonb_build_object('active',coalesce(g.active_count,0),'attention',coalesce(g.attention_count,0)) end as counts,
          p.status='active' and (case when ${!!view} then usage.usable
            else coalesce(t.active,false) or coalesce(g.ongoing,false) end) as active,
          greatest(p.updated_at,p.version_created_at,g.changed_at,t.changed_at) as changed_at,
          null::timestamptz as ended_at, p.grant_ceiling#>>'{calls,agentId}' as voice_id,
          coalesce(g.record_match,false) as record_match,p.created_at,g.last_run_at,
          null::timestamptz as last_conversation_at,
          case when g.plan_id is not null then
            jsonb_build_object('running',g.running_count,'waiting',g.waiting_count) end as activity,
          false as history_only,
          ${jobUsage(tx, tx`p.grant_ceiling`, tx`p.intent_steps`)} as usage
        from visible_plans p
        left join job_groups g on g.plan_id=p.id
        left join job_reviews reviews on reviews.plan_id=p.id
        left join job_plan_versions published on ${!!view} and published.workspace_id=${caller.workspaceId}
          and published.id=p.active_version_id
        left join voice_agents voice on voice.workspace_id=${caller.workspaceId}
          and voice.id::text=p.grant_ceiling#>>'{calls,agentId}'
        left join trigger_groups t on t.plan_id=p.id
        left join object_types o on o.workspace_id=${caller.workspaceId}
          and o.id::text=p.record_action->>'objectTypeId' and o.id=any(${visibleObjects}::uuid[])
        cross join lateral (select published.approved_at is not null and published.withdrawn_at is null as approved) publication
        cross join lateral (select coalesce(p.grant_ceiling ? 'calls',false) and
          (voice.active_version_id is null or voice.pause_reason is not null or not ${!!availability.phone})
          as blocked) outbound
        cross join lateral (select
          outbound.blocked or coalesce(t.start_blocked,false) or coalesce(t.unavailable,false) as blocked,
          publication.approved and not outbound.blocked and
          (coalesce(t.active,false) or o.id is not null or p.record_action is null and
            not coalesce(t.has_start,false) and not exists (
              select 1 from job_drafts d where d.workspace_id=${caller.workspaceId}
                and d.version_id=p.active_version_id
                and exists (select 1 from jsonb_array_elements(d.proposed_triggers) with ordinality as draft(rule,idx)
                  where rule->>'mode'='start' and not (d.applied_triggers ? ((idx-1)::text)))
            )) as usable
        ) usage
        left join exception_groups ex on ex.plan_id=p.id and p.status<>'archived'
        left join exception_reasons er on er.plan_id=p.id and p.status<>'archived'
      ),
      follow_up_plans as (
        select distinct on (p.id) p.id as plan_id,a.id as agent_id,v.agent_id is not null as owned,
          case when v.agent_id is not null then 'enabled' else t.status end as status,
          v.agent_id is not null
            or l.detached_at is null and n.unassigned_at is null and n.id is not null as attached,
          jsonb_build_object('planId',p.id,'name',p.name,'goal',v.goal,'line',n.number,
            'member',m.user_name,'accounts',coalesce(jsonb_path_query_array(accounts.accounts,'$[*].label'),'[]'::jsonb),
            'lastJobOutcome',g.last_outcome,'attention',p.attention,'usage',p.usage,
            'state',case when v.agent_id is not null then
                case when p.state in ('paused','active') then p.state when p.state='ready' then 'active' else 'blocked' end
              when t.status<>'enabled' then t.status
              when p.state='paused' then 'paused'
              when ${!!view} and not t.usable then 'blocked' else 'active' end)
            || case when v.agent_id is not null then '{"owned":true}'::jsonb else '{}'::jsonb end
            || case when ${!!view} then jsonb_strip_nulls(jsonb_build_object(
              'activity',p.activity,'lastRunAt',p.last_run_at,'review',reviews.review)) else '{}'::jsonb end as detail
        from plan_rows p join visible_plans v on v.id=p.id
        left join start_rules t on t.plan_id=p.id and t.source_kind='inbound_call'
        join voice_agents a on a.workspace_id=${caller.workspaceId}
          and a.id::text=coalesce(v.agent_id::text,t.source_spec->>'agentId')
        left join voice_agent_lines l on l.workspace_id=t.workspace_id and l.id::text=t.source_spec->>'lineId'
        left join customer_numbers n on n.workspace_id=l.workspace_id and n.id=l.number_id
        left join lateral retainer_agent_access((v.grant_ceiling#>>'{triggerMember,userId}')::uuid,
          ${caller.workspaceId},null) m on m.role is not null
        left join lateral (${accountLabels(
          tx,
          tx`${caller.workspaceId}::uuid`,
          tx`v.grant_ceiling#>'{triggerMember,accounts}'`,
          tx`${admin(caller)} or v.grant_ceiling#>>'{triggerMember,userId}'=${caller.userId ?? null}`,
        )}) accounts on ${!!voiceId}
        left join job_groups g on g.plan_id=p.id
        left join job_reviews reviews on reviews.plan_id=p.id
        where p.state<>'archived' and (v.agent_id is not null or t.status='enabled' or ${admin(caller)})
        order by p.id,(t.status='enabled') desc nulls last,t.created_at desc,t.id desc
      ),
      -- Only an enabled follow-up on a visible answering line is nested on the main list.
      nested_follow_ups as (
        select f.agent_id,jsonb_agg(f.detail order by p.name,p.id) as items,array_agg(f.plan_id) as plan_ids,
          max(p.changed_at) as changed_at,bool_or(p.active) as active,
          -- An agent's own work asks on the agent's row; only other plans ask as a follow-up.
          bool_or(cardinality(p.attention)>0 and not f.owned) as attention,bool_or(p.record_match or
            ${match(tx, q, tx`p.name`, tx`p.description`)}) as record_match
        from follow_up_plans f join plan_rows p on p.id=f.plan_id
        where f.status='enabled' and f.attached group by f.agent_id
      ),
      work_rows as (
        select * from job_rows
        union all select p.* from plan_rows p where ${!!view || filter !== 'completed'} and
          (${!!view || !!voiceId}
          or not exists (select 1 from nested_follow_ups n where p.id=any(n.plan_ids)))
      ),
      -- History counts as use. For one publication decision prefer a reusable
      -- plan, then a live job. A nested plan counts as use but has no row
      -- for a separate outbound Voice proposal to open from.
      voice_uses as (
        select distinct on (voice_id) voice_id,kind,id,
          ended_at is null and state<>'archived' and
            (not ${!!view} or kind<>'plan' or not exists (
              select 1 from nested_follow_ups n where work_rows.id=any(n.plan_ids)
            )) as can_review
        from work_rows where voice_id is not null and (not ${!!view} or not history_only or ended_at is not null)
        order by voice_id,can_review desc,(kind='plan') desc,id
      ),
      voices as (
        select v.id,v.name,v.pause_reason,v.active_version_id,v.created_at,lines.incoming,lines.live,own.usage is not null as works,own.usage as own_usage,
          own.attention as own_attention,own.exceptions as own_exceptions,own.counts as own_counts,own.state as own_state,
          greatest(v.updated_at,lines.changed_at,proposals.changed_at) as changed_at,
          proposals.review_at,u.kind as carrier_kind,u.id as carrier_id,
          lines.incoming or u.voice_id is null or own.usage is not null
            or (${!!view} and coalesce(v.pause_reason in ('admin','archived'),false))
            or (proposals.review_at is not null and not u.can_review) as standalone
        from voice_agents v
        -- An agent with its own plan has work to do without a line to answer.
        left join lateral (
          select f.detail->'usage' as usage,p.attention,p.exceptions,p.counts,p.state
          from follow_up_plans f join plan_rows p on p.id=f.plan_id where f.owned and f.agent_id=v.id limit 1
        ) own on true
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
        where v.workspace_id=${caller.workspaceId} and ${!!view || filter !== 'completed'}
          and not (v.pause_reason is not distinct from 'admin' and v.active_version_id is null
            and not lines.incoming and proposals.changed_at is null)
      ),
      conversation_activity as (
        select c.agent_id,max(c.started_at) as last_at
        from customer_conversations c
        where ${!!view} and c.workspace_id=${caller.workspaceId} and c.direction='inbound'
          and c.preview_by is null and c.started_at is not null
        group by c.agent_id
      ),
      voice_rows as (
        select 'voice_agent'::text as kind,v.id,v.name,null::text as description,null::text as label,
          case when v.pause_reason='archived' then 'archived'
            when v.pause_reason is not null then
              case when ${!!view} and v.pause_reason<>'admin' then 'blocked' else 'paused' end
            when v.active_version_id is null then 'awaiting_publication'
            when v.own_state='paused' then 'paused'
            when v.live or v.works and not v.incoming then 'active'
            when ${!!view} then case when v.incoming then 'blocked' else 'unassigned' end
            else 'ready' end as state,
          jsonb_build_object('kind',case when v.incoming then 'incoming' else 'voice' end) as start,
          array_remove(array[
            case when v.pause_reason not in ('admin','archived') and ${caller.scopes.includes('admin')} then 'voice_blocked' end,
            case when follow.attention then 'follow_up' end
            ,case when ${!!view} and v.active_version_id is not null and v.pause_reason is null
              and not v.incoming and not v.works then 'assignment' end
            ,case when ${!!view} and v.active_version_id is not null and v.pause_reason is null
              and v.incoming and not v.live then 'unavailable' end
          ],null) || array(select reason from unnest(v.own_attention) reason where reason<>'voice_blocked') as attention,
          coalesce(v.own_exceptions,'[]'::jsonb) as exceptions,v.own_counts as counts,
          (v.active_version_id is not null and v.pause_reason is null and v.own_state is distinct from 'paused'
            and (v.live or v.works and not v.incoming))
            or (not ${!!view} and coalesce(follow.active,false)) as active,
          greatest(v.changed_at,follow.changed_at) as changed_at,null::timestamptz as ended_at,
          null::text as voice_id,coalesce(follow.record_match,false) as record_match,
          v.created_at,null::timestamptz as last_run_at,c.last_at as last_conversation_at,
          null::jsonb as activity,false as history_only,
          coalesce(v.own_usage,'{"agent":false,"llm":false}') || '{"phone":true}'::jsonb as usage,v.review_at,
          follow.items as follow_ups
        from voices v left join nested_follow_ups follow on follow.agent_id=v.id
        left join conversation_activity c on c.agent_id=v.id where v.standalone
      ),
      question_rows as (
        select 'question'::text as kind,q.id,null::text as name,null::text as description,
          null::text as label,'needs_you'::text as state,'{"kind":"review"}'::jsonb as start,
          array['question'] as attention,'[]'::jsonb as exceptions,null::jsonb as counts,
          false as active,q.created_at as changed_at,null::timestamptz as ended_at,
          null::text as voice_id,false as record_match,q.created_at,
          null::timestamptz as last_run_at,null::timestamptz as last_conversation_at,null::jsonb as activity,
          false as history_only,'{"phone":false,"agent":false,"llm":false}'::jsonb as usage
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
        union all select q.*,null,null from question_rows q where ${(!!view || filter !== 'completed') && !voiceId}
      ),
      reviewed as (
        select *,case when review_at is null then attention else array_append(attention,'voice_review') end as reasons,
          coalesce(ended_at,greatest(changed_at,review_at)) as stamp,
          kind='plan' and (exists (select 1 from nested_follow_ups n where candidates.id=any(n.plan_ids))
            or exists (select 1 from automation_requests a join job_drafts d
              on d.workspace_id=a.workspace_id and d.id=a.job_draft_id
              join candidates voice on voice.kind='voice_agent' and voice.id::text=a.voice_receipt->>'savedId'
              where a.workspace_id=${caller.workspaceId} and ${openCombinedSetup(tx)}
                and d.plan_id=candidates.id and d.cancelled_at is null
                and not exists(select 1 from job_plans p where p.id=d.plan_id and p.workspace_id=a.workspace_id and p.active_version_id is not null))) as nested
        from candidates
      ),
      saved_setups as (
        ${workspaceSetups(tx, caller, !!view)}
      ),
      placed_setups as (
        select a.*,parent.kind as parent_kind,parent.id as parent_id
        from saved_setups a
        left join lateral (
          select r.kind,r.id from reviewed r
          where r.ended_at is null and r.state<>'archived' and not r.history_only and not r.nested and (
            a.target=jsonb_build_object('kind',r.kind,'id',r.id)
            or r.kind='voice_agent' and r.id=a.agent_id
            or r.kind='plan' and r.id=a.plan_id
            or r.follow_ups @> jsonb_build_array(jsonb_build_object('planId',a.plan_id))
            or exists (select 1 from voices v
              where not v.standalone and v.carrier_kind=r.kind and v.carrier_id=r.id
                and (v.id=a.agent_id or a.target=jsonb_build_object('kind','voice_agent','id',v.id)))
          )
          order by (r.kind='voice_agent') desc,(r.kind='plan') desc,r.id desc limit 1
        ) parent on true
      ),
      setup_groups as (
        select parent_kind,parent_id,jsonb_agg(summary order by stamp desc,id desc) as requests,
          max(stamp) as stamp,bool_or(${match(tx, q, tx`summary->>'title'`)}) as title_match
        from placed_setups where parent_id is not null group by parent_kind,parent_id
      ),
      workspace_count as (
        select case when ${!!view} then (
          (select count(*) from reviewed r left join setup_groups s on s.parent_kind=r.kind and s.parent_id=r.id
            where ${viewFilter(tx, 'attention', true)})
          + (select count(*) from placed_setups where parent_id is null)
        )::int else 0 end as attention_count
      ),
      ordered as (
        select r.kind,r.id,r.name,r.description,r.label,r.state,r.start,r.reasons as attention,
          r.exceptions,r.counts,r.follow_ups,s.requests as setup_requests,null::jsonb as setup,
          case when ${!!view} then r.activity end as activity,
          case when ${!!view} then r.created_at end as created_at,
          case when ${!!view} then r.last_run_at end as last_run_at,
          case when ${!!view} then r.last_conversation_at end as last_conversation_at,
          greatest(r.stamp,s.stamp) as stamp,r.voice_id,r.usage as row_usage,
          case when ${filter === 'completed'} then 0
            when ${!!view} then 2 when cardinality(reasons)>0 then 3
            when active then 2 when ended_at is null then 1 else 0 end as priority
        from reviewed r left join setup_groups s on s.parent_kind=r.kind and s.parent_id=r.id
        where (${viewFilter(tx, filter, !!view)})
          and ${voiceId ? tx`(voice_id=${voiceId} or follow_ups is not null)` : tx`true`}
          and (record_match or s.title_match or ${match(tx, q, tx`name`, tx`description`, tx`label`)})
        union all
        select 'setup',id,null,null,null,null,null,null,null,null,null,null,summary,null,null,null,null,stamp,null,null,3
        from placed_setups where ${filter === 'attention'} and parent_id is null
          and ${match(tx, q, tx`summary->>'title'`)}
      ),
      paged as (
        select * from ordered
        where ${
          boundary
            ? tx`(priority,stamp,kind,id)<(${boundary[0]}::int,${boundary[1]}::timestamptz,${boundary[2]},${boundary[3]}::uuid)`
            : tx`true`
        }
        order by priority desc,stamp desc,kind desc,id desc limit ${limit + 1}
      ),
      presented as (
        select r.*,r.stamp::text as cursor_stamp,
          -- Read job definitions only for the jobs on this page, not for all visible history.
          coalesce(r.row_usage,(select ${jobUsage(tx, tx`j.authority`, tx`v.intent_steps`)}
            from jobs j join job_plan_versions v on v.workspace_id=j.workspace_id and v.id=j.version_id
            where r.kind='job' and j.workspace_id=${caller.workspaceId} and j.id=r.id)) as usage,
          ${
            view
              ? tx`null::uuid`
              : tx`(select a.id ${setupSources(tx, caller)}
            and ${setupMatches(tx, tx`r.kind`, tx`r.id`)}
            order by a.updated_at desc,a.id desc limit 1)`
          } as setup_request_id,
          (select jsonb_build_object('kind','voice','id',v.id,'proposalId',proposal.id) || coalesce((select jsonb_build_object('requestId',a.id) from automation_requests a where a.workspace_id=v.workspace_id and a.voice_receipt->>'revision'=proposal.id::text and a.cancelled_at is null
            and ${automationDecisionAudience(tx, setupOwner(caller), admin(caller))} limit 1),'{}'::jsonb)
            from voice_agent_proposals proposal join voice_agents v
              on v.workspace_id=proposal.workspace_id and v.id=proposal.agent_id
            where v.workspace_id=${caller.workspaceId} and ${canReviewVoice}
              and v.id::text=case when r.kind='voice_agent' then r.id::text else r.voice_id end
              and proposal.published_version_id is null and proposal.withdrawn_at is null
              and proposal.base_version_id is not distinct from v.active_version_id
              and r.attention @> array['voice_review']
            order by proposal.created_at desc,proposal.id desc limit 1) as voice_review,
          ${
            view
              ? tx`(select review from job_reviews where plan_id=own.plan_id)`
              : tx`(select draft.review from job_review_candidates draft where draft.review is not null
              and (r.kind='plan' and draft.plan_id=r.id or r.kind='voice_agent' and exists (
                select 1 from job_triggers t where t.workspace_id=${caller.workspaceId} and t.plan_id=draft.plan_id
                  and t.status='enabled' and t.source_kind='inbound_call' and t.source_spec->>'agentId'=r.id::text))
              order by draft.created_at desc,draft.draft_id desc limit 1)`
          } as job_review
        ,(select counts from reason_counts where plan_id=own.plan_id) as attention_counts
        ,(select active_version_id from visible_plans where id=r.id and r.kind='plan') as active_version_id
        ,(select status from visible_plans where id=r.id and r.kind='plan') as plan_status
        from paged r
        -- The row's plan: itself, or the one of its own that an agent works by.
        left join lateral (select case r.kind when 'plan' then r.id when 'voice_agent' then
          (select (f->>'planId')::uuid from jsonb_array_elements(r.follow_ups) f where f ? 'owned' limit 1)
          end as plan_id) own on true
      )
      select attention_count,coalesce((select jsonb_agg(to_jsonb(r)||jsonb_build_object('stamp',r.cursor_stamp)
        order by priority desc,stamp desc,kind desc,id desc) from presented r),'[]'::jsonb) as page
      from workspace_count`;
      const page = result[0].page;
      const jobIds = [
        ...new Set(
          page.flatMap((row) =>
            row.kind === 'setup'
              ? []
              : [
                  ...(row.kind === 'job' ? [row.id] : []),
                  ...row.exceptions.flatMap((exception) =>
                    exception.jobId ? [exception.jobId] : [],
                  ),
                ],
          ),
        ),
      ];
      const jobs = jobIds.length
        ? await tx<JobRow[]>`${jobRows(tx, caller)} and j.id=any(${jobIds}::uuid[])`
        : [];
      const retry = await retryActions(tx, caller, jobs);
      const planIdentity = await jobControlRole(tx, caller, 'admin');
      for (const row of page) {
        if (row.kind === 'setup') continue;
        row.actions =
          row.kind === 'plan'
            ? planActions(planIdentity, {
                kind: 'shared',
                status: row.plan_status ?? '',
                active_version_id: row.active_version_id,
              })
            : { retry: retry.get(row.id) ?? notAvailable, stop: notAvailable };
        row.exceptions = row.exceptions.map((exception) => ({
          ...exception,
          actions: { retry: retry.get(exception.jobId ?? '') ?? notAvailable },
        }));
      }
      type Whole = { row: ListRow; agentId: string | null; planId: string | null };
      const whole = page.flatMap((row): Whole[] =>
        row.kind === 'plan'
          ? [{ row, agentId: null, planId: row.id }]
          : row.kind === 'voice_agent'
            ? [
                {
                  row,
                  agentId: row.id,
                  planId: row.follow_ups?.find(({ owned }) => owned)?.planId ?? null,
                },
              ]
            : [],
      );
      if (whole.length) {
        const channels = await automationChannels(tx, caller.workspaceId, whole);
        const following = await automationFollowing(
          tx,
          caller,
          await getSchema(tx, caller.workspaceId),
          whole.flatMap(({ planId }) => (planId ? [planId] : [])),
        );
        for (const [index, { row, planId }] of whole.entries()) {
          row.channels = channels[index]?.filter(({ on }) => on).map(({ kind }) => kind) ?? [];
          const { follows, jobs } = (planId && following.get(planId)) || {};
          if (follows && jobs)
            row.following = { one: follows.one, many: follows.many, active: jobs.active };
        }
      }
      return result;
    },
    member(caller) ?? undefined,
  );
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items: items
      .filter((row) => row.kind !== 'setup')
      .map(
        ({
          kind,
          id,
          usage,
          name,
          description,
          label,
          state,
          start,
          attention,
          exceptions,
          counts,
          attention_counts,
          active_version_id,
          actions,
          follow_ups,
          setup_request_id,
          voice_review,
          job_review,
          setup_requests,
          activity,
          created_at,
          last_run_at,
          last_conversation_at,
          channels,
          following,
        }) => ({
          ref: { kind, id },
          usage,
          ...(channels && { channels }),
          ...(following && { following }),
          name,
          description,
          recordLabel: label,
          state,
          start,
          attention,
          exceptions,
          attentionCounts: {
            ...Object.fromEntries(attention.map((reason) => [reason, 1])),
            ...attention_counts,
          },
          activeVersionId: active_version_id,
          actions,
          ...(counts ? { counts } : {}),
          ...(follow_ups ? { followUps: follow_ups } : {}),
          ...(setup_request_id && { setupRequestId: setup_request_id }),
          ...((voice_review ?? job_review) && { review: voice_review ?? job_review ?? undefined }),
          ...(view && voice_review && job_review && { reviews: [voice_review, job_review] }),
          ...(setup_requests && { setupRequests: setup_requests }),
          ...(activity && { activity }),
          ...(created_at && { createdAt: created_at }),
          ...(last_run_at && { lastRunAt: last_run_at }),
          ...(last_conversation_at && { lastConversationAt: last_conversation_at }),
        }),
      ),
    nextCursor:
      rows.length > limit && last
        ? Buffer.from(JSON.stringify([last.priority, last.stamp, last.kind, last.id])).toString(
            'base64url',
          )
        : null,
    unavailable,
    ...(view && {
      attentionCount: attention_count,
      workspaceSetups: items.filter((row) => row.kind === 'setup').map((row) => row.setup),
    }),
  };
}

function viewFilter(
  tx: Tx,
  filter: Input['filter'] | NonNullable<Input['view']>,
  workspace: boolean,
) {
  switch (filter) {
    case 'attention':
      return tx`(${!workspace} or not r.history_only and not r.nested)
        and (cardinality(reasons)>0 or s.parent_id is not null)`;
    case 'active':
      return tx`active and (${!workspace} or not r.history_only and not r.nested)`;
    case 'completed':
      return tx`r.kind='job' and r.ended_at is not null`;
    case 'paused':
      return tx`state='paused' or (r.kind='voice_agent' and r.state='blocked' and exists (
        select 1 from voices v where v.id=r.id and v.pause_reason is not null
      ))`;
    case 'archived':
      return tx`state='archived'`;
    case 'off':
      return tx`state='off'`;
    default:
      return tx`true`;
  }
}

/** Whether a setup made or edits this resource: `voice` is its Voice draft, `d` its Job draft. */
export function setupMatches(tx: Tx, kind: ReturnType<Tx>, id: ReturnType<Tx>) {
  return tx`(a.target=jsonb_build_object('kind',${kind},'id',${id}) or
    (${kind}='voice_agent' and coalesce(a.voice_receipt,voice.receipt)->>'savedId'=${id}::text) or
    (${kind}='plan' and d.plan_id=${id}) or (${kind}='job' and d.started_job_id=${id}))`;
}

function setupOwner(caller: Caller) {
  return caller.staff || caller.apiKey || caller.agent?.task ? null : (caller.person?.id ?? null);
}

/** The number comes next: the voice agent is live, and no plan can go on without it. */
const numberLeft = (tx: Tx) => tx`(a.progress#>>'{phone,state}'<>'live'
  and a.progress#>>'{voice,state}'='live' 
  and (coalesce(a.progress#>>'{plan,state}','live')='live' or a.job_setup->>'combined'='true'))`;

/** The caller's unfinished setups. Their drafts may since have been replaced or gone stale. */
export function setupSources(tx: Tx, caller: Caller, workspace = false) {
  const owner = setupOwner(caller);
  return tx`from automation_requests a
    left join feature_build_drafts voice on voice.workspace_id=a.workspace_id and voice.id=a.voice_draft_id
    left join voice_agent_proposals pr on pr.workspace_id=a.workspace_id and pr.id::text=coalesce(a.voice_receipt,voice.receipt)->>'revision'
    left join job_drafts d on d.workspace_id=a.workspace_id and d.id=a.job_draft_id
    left join job_plan_versions v on v.workspace_id=d.workspace_id and v.id=d.version_id
    where a.workspace_id=${caller.workspaceId} and a.owner_id=${owner} and a.journey and a.cancelled_at is null
      and (
        (${workspace} and a.control is not null and a.control->>'receipt' is null
          and (${admin(caller)} or ${editor(caller)} and a.control->>'role'<>'admin'))
        or
        exists (select 1 from job_bulk_reviews br where br.workspace_id=a.workspace_id and br.id=a.bulk_review_id and br.receipt is null)
        or ${setupLeft(tx)}
      )`;
}

function workspaceSetups(tx: Tx, caller: Caller, enabled: boolean) {
  return tx`select a.id,a.updated_at as stamp,a.agent_id,a.plan_id,a.target,
    jsonb_build_object(
      'requestId',a.id,'revision',a.revision,'title',a.title,'createdAt',a.created_at,
      'target',coalesce(a.target,case when a.agent_id is not null then jsonb_build_object('kind','voice_agent','id',a.agent_id)
        when a.plan_id is not null then jsonb_build_object('kind','plan','id',a.plan_id) end),
      'statusPath','/app/w/'||w.slug||'/automations/decide/'||a.id,
      'next',step.label,'step',step.kind
    ) || case when a.chat_id is not null then jsonb_build_object('chatId',a.chat_id) else '{}'::jsonb end as summary
    from workspaces w cross join lateral (
      select a.*,pr.agent_id,d.plan_id,
        case when a.control is not null then 'change'
          when a.bulk_review_id is not null then 'start'
          when ${numberLeft(tx)} then 'number'
          when a.job_setup->>'combined'='true' and v.validation->>'status'='pending' then 'checking'
          when a.job_setup->>'combined'='true' and v.validation->>'status'='invalid' then 'fix'
          when a.job_setup->>'combined'='true' and pr.published_version_id is null then 'joint'
          when a.voice_draft_id is not null and pr.published_version_id is null
            then case when pr.id is null then 'voice' else 'publish' end
          when a.job_draft_id is null then 'continue'
          when v.validation->>'status'='pending' then 'checking'
          when v.validation->>'status'='invalid' then 'fix'
          when d.start_request_id is not null then 'start'
          when v.approved_at is not null then 'activate'
          else 'job' end as step_kind
      ${setupSources(tx, caller, true)}
      and ${enabled && !!setupOwner(caller)}
    ) a
    join (values ('change','Open change request'),('start','Review Start'),
      ('voice','Review Voice draft'),('publish','Review Voice publication'),('joint','Review phone and after-call work'),
      ('number','Choose its phone number'),('continue','Continue Job setup'),('checking','Checking Job draft'),('fix','Fix Job draft'),
      ('activate','Review start rules'),('job','Review Job draft')) as step(kind,label) on step.kind=a.step_kind
    where w.id=${caller.workspaceId}`;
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
      '/app/w/'||(select slug from workspaces where id=a.workspace_id)||'/automations/decide/'||a.id as "statusPath",
      case when ${numberLeft(tx)} then 'Choose its phone number'
        when a.job_setup->>'combined'='true' and pr.published_version_id is null
        then case when v.validation->>'status'='pending' then 'Checking after-call draft'
          else 'Review phone and after-call work together' end
        when a.voice_draft_id is not null and pr.published_version_id is null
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

/** Job capabilities come from its shown/pinned version and effective call authority. */
function jobUsage(tx: Tx, authority: ReturnType<Tx>, steps: ReturnType<Tx>) {
  return tx`jsonb_build_object('phone',${authority}#>>'{calls,agentId}' is not null,
    'agent',coalesce(jsonb_path_exists(${steps},'$.* ? (@.operation == "agent.turn")'),false),
    'llm',coalesce(jsonb_path_exists(${steps},'$.* ? (@.operation == "model.generate")'),false))`;
}

function jobCandidates(
  tx: Tx,
  caller: Caller,
  available: boolean,
  visibleObjects: string[],
  workspace: boolean,
) {
  return tx`visible_plans as materialized (
    ${planRows(tx, caller)} and p.kind='shared' and ${available}
  ),
  assigned_questions as materialized (
    select distinct on (q.job_id) q.id,q.job_id,q.created_at from job_questions q
    where q.workspace_id=${caller.workspaceId} and q.recipient_user_id=${member(caller)}
      and q.closed_at is null and ${available}
      and not exists (select 1 from jobs j where j.workspace_id=q.workspace_id and j.id=q.job_id
        and j.plan_kind='agent')
    order by q.job_id,q.created_at desc,q.id desc
  ),
  job_candidates as materialized (
    select j.* from jobs j where j.workspace_id=${caller.workspaceId}
      and ${jobVisible(tx, caller)} and ${available}
  ),
  run_activity as (
    select r.job_id,max(r.finished_at) as finished_at,max(r.claimed_at) as last_at,
      bool_or(r.state='leased' and r.lease_until>now()) as executing
    from job_runs r join job_candidates j on r.workspace_id=j.workspace_id and r.job_id=j.id
    where r.workspace_id=${caller.workspaceId} group by r.job_id
  ),
  visible_jobs as materialized (
    select j.id,j.plan_id,j.plan_kind,p.status as plan_status,v.name,v.description,r.label,j.outcome,
      case when timing.status='missed_start' then 'expired' else coalesce(timing.status,j.state) end as state,
      case when timing.status='missed_start' then j.start_at+${startWindow(tx)}
        else j.ended_at end as ended_at,
      j.start_at,j.start_zone,timing.status='missed_start' as missed_start,
      case when j.state in ('waiting','needs_you') and timing.status is null then
        case when j.failing_since is null then j.timer_at else ${nextTry(tx, tx`j`)} end end as next_check,
      q.id as question_id,j.authority#>>'{calls,agentId}' as voice_id,
      greatest(j.started_at,j.ended_at,q.created_at,recent.finished_at) as changed_at,
      case when j.plan_kind='one_off' then p.created_at else j.started_at end as created_at,
      recent.last_at as last_run_at,coalesce(recent.executing,false) as executing,
      j.authority ? 'calls' and (voice.active_version_id is null or voice.pause_reason is not null) as voice_blocked,
      array_remove(array[
        case when q.id is not null then 'question' end,
        case when j.failing_since is not null and timing.status is distinct from 'missed_start' then 'failing' end,
        case when timing.status='missed_start' and j.missed_start_acknowledged_at is null
          and ${editor(caller)} and j.authority->>'principalUserId'=${member(caller)} then 'missed_start' end,
        case when j.ended_at is null and timing.status is distinct from 'missed_start'
          and (${workspace} and j.authority ? 'calls' and (voice.active_version_id is null or voice.pause_reason is not null)
            or voice.pause_reason<>'admin') then 'voice_blocked' end,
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
    from job_candidates j join job_plan_versions v on v.workspace_id=j.workspace_id and v.id=j.version_id
    join job_plans p on p.workspace_id=j.workspace_id and p.id=j.plan_id
    cross join lateral (select ${jobStartStatus(tx)} as status) timing
    left join records r on r.workspace_id=j.workspace_id and r.id=j.focus_record_id
      and r.deleted_at is null and r.object_type_id=any(${visibleObjects}::uuid[])
    left join assigned_questions q on q.job_id=j.id
    left join voice_agents voice on voice.workspace_id=j.workspace_id and voice.id::text=j.authority#>>'{calls,agentId}'
    left join run_activity recent on recent.job_id=j.id
  )`;
}
