import type { AutomationChannel, AutomationContact } from '@retainer/shared';
import type { Fragment } from 'postgres';
import type { Tx } from '../db/tx.js';
import { EMAIL_EVENT_CHANNELS, EMAIL_TOOLS } from '../job-runtime/review.js';

type Scope = {
  /** Also every call and chat of this agent, whether or not a job had to do with it. */
  agentId?: string | null;
  /** The jobs `j` the caller may see, as a condition. */
  jobs: Fragment;
  /** List a contact once for each job that got it, not once in all. */
  perJob?: boolean;
};

/**
 * Every contact with people: calls and chats, the emails and WhatsApp messages
 * its jobs sent, and the emails those jobs received. A job's emails and
 * messages are listed only for a caller who may see the job. Rows are narrow,
 * because counting and paging read all of them: `contactDetails` has the rest.
 */
export function contacts(
  tx: Tx,
  workspace: string,
  { agentId, jobs, perJob = false }: Scope,
): Fragment {
  const each = perJob ? tx`,job_id` : tx``;
  return tx`scope as materialized (
      select j.id,j.focus_record_id from jobs j
      where j.workspace_id=${workspace} and ${jobs}
    ),
    received as materialized (
      select i.id,i.job_id,i.kind,i.received_at,s.focus_record_id,
        (i.payload->>'conversationId')::uuid as conversation_id,
        coalesce(i.payload->>'eventId',i.payload->>'recordId')::uuid as event_id
      from job_inbox i join scope s on s.id=i.job_id
      where i.workspace_id=${workspace} and i.kind in ('call','event','reply','start')
    ),
    talks as (
      select distinct on (id${each}) id,job_id from (
        select c.id,c.job_id,0 as rank,null::timestamptz as at from customer_conversations c
          join scope s on s.id=c.job_id where c.workspace_id=${workspace}
        union all select c.id,i.job_id,1,i.received_at from received i
          join customer_conversations c on c.workspace_id=${workspace} and c.id=i.conversation_id
          where i.kind='call'
        union all select c.id,i.job_id,1,i.received_at from received i
          join customer_conversations c on c.workspace_id=${workspace} and c.event_id=i.event_id
          where i.kind in ('call','event')
        union all select c.id,null,2,null from customer_conversations c
          where c.workspace_id=${workspace} and c.agent_id=${agentId ?? null}
      ) found order by id${each},rank,at
    ),
    -- One email can reach several jobs, and start or wake each.
    emails as (
      select distinct on (coalesce(i.event_id,i.id)${each}) i.id,i.job_id,i.event_id,i.focus_record_id,
        coalesce(e.occurred_at,i.received_at) as at
      from received i
      left join event_records e on e.workspace_id=${workspace} and e.record_id=i.event_id
      where i.kind='reply' or i.kind in ('event','start') and e.channel=any(${EMAIL_EVENT_CHANNELS}::text[])
      order by coalesce(i.event_id,i.id)${each},i.received_at,i.id
    ),
    contacts as materialized (
      select c.id,'conversation' as source,case when c.channel='voice' then 'phone' else 'whatsapp' end as channel,
        c.direction,coalesce(c.started_at,c.created_at) as at,t.job_id,c.event_id,c.called_record_id as person_id
      from talks t join customer_conversations c on c.workspace_id=${workspace} and c.id=t.id
      where c.preview_by is null
      union all
      select a.id,'action',case when a.kind='whatsapp' then 'whatsapp' else 'email' end,'outbound',
        coalesce(a.dispatch_at,a.created_at),s.id,null,s.focus_record_id
      from job_actions a join scope s on s.id=a.job_id
      where a.workspace_id=${workspace} and a.status='done' and a.effect_class='send'
        and (a.kind='whatsapp' or a.account_binding->>'registrationId'||':'||a.operation=any(${EMAIL_TOOLS}::text[]))
      union all
      select id,'reply','email','inbound',at,job_id,event_id,focus_record_id from emails
    )`;
}

/** What a list says about each contact in `rows`, read only for the ones it shows. */
export function contactDetails(tx: Tx, workspace: string, rows: Fragment, visible: string[]) {
  return tx`select p.id,p.source,p.channel,p.direction,p.at,p.job_id,
      case p.source when 'conversation' then v.event_id when 'reply' then e.id
        else case when a.kind='whatsapp' then (a.result->>'eventId')::uuid end end as event_id,
      case p.source when 'conversation' then coalesce(who.record_id,p.person_id)
        when 'action' then coalesce(case when a.kind='whatsapp' then (a.resolved_input->>'recordId')::uuid end,p.person_id)
        else p.person_id end as person_id,
      case p.source when 'conversation' then v.caller_number
        when 'action' then coalesce(a.resolved_input#>>'{to,0}',a.resolved_input->>'to',a.request#>>'{input,to}') end as handle,
      case p.source when 'conversation' then v.finish->>'summary' when 'reply' then left(e.label,300)
        else left(case when a.kind='whatsapp' then regexp_replace(a.resolved_input->>'summary','^[^\n]*\n','')
          else coalesce(a.resolved_input->>'subject',a.request#>>'{input,subject}',a.request#>>'{input,body}') end,300) end as summary,
      coalesce(v.outcome,v.status) as outcome,
      case when v.channel='voice' then extract(epoch from v.ended_at-v.started_at)::int end as seconds,
      case when v.channel='text' then jsonb_array_length(v.text_history) end as messages,
      jsonb_path_exists(coalesce(v.scope,'[]'),'$[*] ? (@.createdContact == true)') as new_person
    from ${rows} p
    left join customer_conversations v on p.source='conversation' and v.workspace_id=${workspace} and v.id=p.id
    left join lateral (select l.record_id from event_links l
      where l.workspace_id=${workspace} and l.event_id=v.event_id and l.link='participant'
        and l.record_id is not null order by l.position limit 1) who on true
    left join job_actions a on p.source='action' and a.workspace_id=${workspace} and a.id=p.id
    left join records e on p.source='reply' and e.workspace_id=${workspace} and e.id=p.event_id
      and e.deleted_at is null and e.object_type_id=any(${visible}::uuid[])`;
}

/** For jobs the caller may see: where each stands in its latest run's words, and its last contact with the person. */
export async function jobStandings(tx: Tx, workspace: string, jobIds: string[]) {
  if (!jobIds.length) return new Map<string, JobStanding>();
  const rows = await tx<
    {
      id: string;
      standing: string | null;
      channel: AutomationChannel | null;
      direction: 'inbound' | 'outbound';
      at: Date;
    }[]
  >`with ${contacts(tx, workspace, { jobs: tx`j.id=any(${jobIds}::uuid[])`, perJob: true })}
    select s.id,(select r.log_line from job_runs r where r.workspace_id=${workspace}
        and r.job_id=s.id and r.state='settled' and r.log_line is not null
        order by r.number desc limit 1) as standing,
      last.channel,last.direction,last.at
    from scope s left join lateral (select c.channel,c.direction,c.at from contacts c
      where c.job_id=s.id order by c.at desc,c.id desc limit 1) last on true`;
  return new Map(
    rows.map(({ id, standing, channel, direction, at }) => [
      id,
      {
        standing,
        lastContact: channel ? { channel, direction, at: at.toISOString() } : null,
      },
    ]),
  );
}
type JobStanding = {
  standing: string | null;
  lastContact: Pick<AutomationContact, 'channel' | 'direction' | 'at'> | null;
};
