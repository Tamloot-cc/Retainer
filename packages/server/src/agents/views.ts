import type {
  AgentCheckState,
  AssignmentAnswer,
  AssignmentFilter,
  AssignmentMessage,
  AssignmentOpenItems,
  AssignmentQuestion,
  AssignmentSummary,
  AssignmentTarget,
  AssignmentTest,
} from '@retainer/shared';
import type { Fragment } from 'postgres';
import { isUnknown, unknownActions } from '../assignment-runtime/decisions.js';
import type { JobAction, JobInput, JobTest } from '../assignment-runtime/types.js';
import { liveJobStates } from '../assignment-runtime/types.js';
import { isUuid } from '../db/ids.js';
import { after, page } from '../db/pagination.js';
import type { Tx } from '../db/tx.js';
import { withoutPageKeys } from '../page-address.js';
import { isAgentCall } from './call-view.js';
import { checkState } from './code.js';
import { phoneEnvelope } from './phone.js';
import { whatsappEnvelope } from './whatsapp.js';

/**
 * Where agents and their assignments stand (agents-rebuild-step-4 §6.1), as a
 * member or their agent reads it. Filtering, counting and paging happen in
 * Postgres. What a test left is read by its own ID and counted nowhere.
 */

const isLive = (tx: Tx) => tx`j.state=any(${[...liveJobStates]}::text[])`;

/** Whether the assignment `j` began for a routine: what its first start says stays true. */
const isRoutine = (
  tx: Tx,
) => tx`coalesce((select first.payload ? 'routine' from assignment_inbox first
  where first.workspace_id=j.workspace_id and first.assignment_id=j.id order by first.seq limit 1),false)`;

const hasUnknown = (tx: Tx) => tx`exists(select 1 from assignment_actions a
  where a.workspace_id=j.workspace_id and a.assignment_id=j.id and ${isUnknown(tx)})`;

const asks = (tx: Tx, member: string | null) => tx`exists(select 1 from assignment_questions q
  where q.workspace_id=j.workspace_id and q.assignment_id=j.id and q.closed_at is null
    and q.recipient_user_id=${member})`;

/** Whether the member has something to do: an open question, or work only a person can go on with. */
const needsAttention = (
  tx: Tx,
  member: string | null,
) => tx`((${isLive(tx)} and ${asks(tx, member)})
  or (((j.state_reason in ('invalid_stop_rule','model_budget') and j.ended_at is null) or j.takeover_needed_at is not null)
    and j.authority->>'questionRecipientUserId'=${member}))`;

/** Whether its last run failed, or its budget ran out before it handed over. */
const isFailing = (tx: Tx) => tx`(j.failing_since is not null or j.takeover_needed_at is not null)`;

export type AgentCounts = {
  work: number;
  routines: number;
  failing: number;
  questions: number;
  unknown: number;
  blocked: number;
};

/** What a list says of an agent beside its name, to join to `agents p` as `counts`. */
export const agentCounts = (tx: Tx, member: string | null) => tx`left join lateral (
    select count(*) filter (where x.live and not x.routine)::int as work,
      count(*) filter (where x.live and x.routine)::int as routines,
      count(*) filter (where x.failing)::int as failing,
      count(*) filter (where x.asks)::int as questions,
      count(*) filter (where x.lost)::int as unknown,
      (select count(*)::int from agent_triggers t where t.workspace_id=p.workspace_id
        and t.agent_id=p.id and t.status='blocked') as blocked
    from (select ${isLive(tx)} as live,${isFailing(tx)} as failing,
        case when ${isLive(tx)} then ${isRoutine(tx)} else false end as routine,
        ${needsAttention(tx, member)} as asks,
        ${hasUnknown(tx)} as lost
      from assignments j where j.workspace_id=p.workspace_id and j.agent_id=p.id and j.test is null) x
  ) counts on true`;

export const pendingCheck = (id: string | null, validation: unknown): AgentCheckState | null =>
  id ? checkState(validation).check : null;

export type AssignmentRow = {
  id: string;
  agent_id: string;
  agent_name: string | null;
  goal: string | null;
  instructions: string | null;
  about_id: string | null;
  about_label: string | null;
  state: AssignmentSummary['state'];
  state_reason: string | null;
  takeover_needed_at: Date | null;
  outcome: string | null;
  started_by: AssignmentSummary['startedBy'];
  started_at: Date;
  ended_at: Date | null;
  expires_at: Date;
  notes: unknown;
  conversation_summary: { text: string } | null;
  call_brief: string | null;
  send_count: number;
  version_id: string;
  version_number: number | null;
  routine: boolean;
  failing: boolean;
  unknown: boolean;
  question: QuestionRow | null;
  last: { kind: string; text: string | null; waitsFor: string | null; at: string } | null;
  wake_at: Date | null;
  wake_reason: string | null;
  on_call: { person: string | null; since: string } | null;
  test: JobTest | null;
  stamp: string;
};
type QuestionRow = {
  id: string;
  question: string;
  options: string[] | null;
  askedAt: string;
  recipientId: string;
  recipientName: string | null;
};

const questionView = (row: QuestionRow, member: string | null): AssignmentQuestion => ({
  id: row.id,
  question: row.question,
  options: row.options ?? [],
  recipient: { id: row.recipientId, name: row.recipientName },
  askedAt: new Date(row.askedAt).toISOString(),
  yours: row.recipientId === member,
});

function rows(tx: Tx, workspaceId: string, where: Fragment, limit: number) {
  // The page is cut first, and only its rows are described.
  return tx<AssignmentRow[]>`with page as materialized (
      select j.*,j.started_at::text as stamp from assignments j
      where j.workspace_id=${workspaceId}  and ${where}
      order by j.started_at desc,j.id desc limit ${limit})
    select j.id,j.agent_id,v.name as agent_name,j.input->>'goal' as goal,
      j.input->>'instructions' as instructions,j.about_id,r.label as about_label,j.state,
      j.state_reason,j.takeover_needed_at,j.outcome,j.started_by,j.started_at,j.ended_at,j.expires_at,
      j.notes,j.conversation_summary,j.call_brief,j.send_count,j.version_id,own.number as version_number,j.stamp,j.test,
      ${isFailing(tx)} as failing,${isRoutine(tx)} as routine,
      ${hasUnknown(tx)} as unknown,question.row as question,last.row as last,
      wake.at as wake_at,wake.reason as wake_reason,line.row as on_call
    from page j join agents p on p.workspace_id=j.workspace_id and p.id=j.agent_id
      left join agent_versions v on v.workspace_id=p.workspace_id
        and v.id=coalesce(p.active_version_id,j.version_id)
      left join agent_versions own on own.workspace_id=j.workspace_id and own.id=j.version_id
      left join records r on r.workspace_id=j.workspace_id and r.id=j.about_id
      left join lateral (select jsonb_build_object('id',q.id,'question',q.question,'options',
          q.options,'askedAt',q.created_at,'recipientId',q.recipient_user_id,
          'recipientName',u.name) as row
        from assignment_questions q left join retainer_workspace_members() u
          on u.user_id=q.recipient_user_id
        where q.workspace_id=j.workspace_id and q.assignment_id=j.id and q.closed_at is null limit 1
      ) question on true
      left join lateral (select jsonb_build_object('kind',coalesce(said.ending->>'kind',
          run.reported_ending->>'kind'),'text',run.log_line,'waitsFor',said.ending->>'for',
          'at',run.finished_at) as row
        from assignment_runs run left join lateral (select d.ending from assignment_decisions d
          where d.workspace_id=run.workspace_id and d.run_id=run.id
          order by d.number desc limit 1) said on true
        where run.workspace_id=j.workspace_id and run.assignment_id=j.id and run.kind='run'
          and run.state='settled' and run.reported_ending is not null
        order by run.number desc limit 1) last on true
      left join lateral (select next.at,next.reason from (
          select w.at,w.reason from assignment_wakeups w where w.workspace_id=j.workspace_id
            and w.assignment_id=j.id and w.cancelled_at is null and w.fired_at is null
          union all
          select t.next_tick_at,null from agent_triggers began join agent_triggers t
            on t.workspace_id=began.workspace_id and t.agent_id=began.agent_id and t.name=began.name
              and t.source_kind='schedule' and t.status='enabled' and t.action->>'key'='trigger'
          where began.workspace_id=j.workspace_id and began.agent_id=j.agent_id
            and began.id::text=j.input->>'triggerId' and began.source_kind='schedule'
            and t.due_at<j.expires_at
        ) next where j.ended_at is null order by next.at limit 1) wake on true
      left join lateral (select jsonb_build_object('person',c.caller_number,
          'since',coalesce(c.started_at,c.created_at)) as row
        from customer_conversations c join assignment_runs lease on lease.id=c.run_id
          and lease.state='leased'
        where c.workspace_id=j.workspace_id and c.assignment_id=j.id and ${isAgentCall(tx, tx`c.`)}
        limit 1) line on true
    order by j.started_at desc,j.id desc`;
}

/** One assignment, a test included. */
export async function assignmentRow(tx: Tx, workspaceId: string, id: string) {
  const [row] = await rows(tx, workspaceId, tx`j.id=${id}`, 1);
  return row;
}

/** A page of assignments, newest first. Tests are left out. */
export async function assignmentPage(
  tx: Tx,
  workspaceId: string,
  member: string | null,
  filter: AssignmentFilter & { cursor?: string | undefined; limit: number },
) {
  const { agent, about, attention, kind, state, cursor, limit } = filter;
  const all = tx`true`;
  const found = await rows(
    tx,
    workspaceId,
    tx`j.test is null
      and ${agent ? tx`j.agent_id=${agent}` : all}
      and ${about ? tx`j.about_id=${about}` : all}
      and ${state ? (state === 'live' ? isLive(tx) : tx`not ${isLive(tx)}`) : all}
      and ${attention === 'mine' ? needsAttention(tx, member) : all}
      and ${attention === 'failed' ? isFailing(tx) : all}
      and ${attention === 'unknown' ? hasUnknown(tx) : all}
      and ${kind ? tx`${isRoutine(tx)}=${kind === 'routine'}` : all}
      and ${after(tx, tx`j.started_at`, tx`j.id`, cursor, true)}`,
    limit + 1,
  );
  const { items, nextCursor } = page(found, limit);
  return { items: items.map((row) => assignmentSummary(row, member)), nextCursor };
}

export function assignmentSummary(row: AssignmentRow, member: string | null): AssignmentSummary {
  const question = row.question && questionView(row.question, member);
  return {
    id: row.id,
    agentId: row.agent_id,
    agentName: row.agent_name ?? '',
    kind: row.routine ? 'routine' : 'work',
    versionNumber: row.version_number,
    goal: row.goal ?? '',
    about: row.about_id ? { id: row.about_id, label: row.about_label } : null,
    state: row.state,
    reason: row.state_reason,
    outcome: row.outcome,
    startedBy: row.started_by,
    startedAt: row.started_at.toISOString(),
    endedAt: row.ended_at?.toISOString() ?? null,
    expiresAt: row.expires_at.toISOString(),
    lastEnding: row.last && {
      kind: row.last.kind,
      text: row.last.text ?? '',
      waitsFor: row.last.waitsFor ?? (row.last.kind === 'phone_call' ? 'call' : null),
      at: new Date(row.last.at).toISOString(),
    },
    nextWake: row.wake_at && { at: row.wake_at.toISOString(), reason: row.wake_reason },
    onCall: row.on_call && {
      person: row.on_call.person,
      since: new Date(row.on_call.since).toISOString(),
    },
    flags: { question: !!question, unknownResult: row.unknown, failing: row.failing },
    questionsForYou: question?.yours ? [question] : [],
  };
}

/** The question an assignment waits on, whoever it was put to. */
export const openQuestion = (row: AssignmentRow, member: string | null) =>
  row.question ? [questionView(row.question, member)] : [];

/** Who or what a call is for, from what the server resolved, else from what was asked. */
export function actionTarget(
  action: Pick<JobAction, 'kind' | 'resolved_input' | 'request' | 'targets'>,
  labels: ReadonlyMap<string, string | null>,
): AssignmentTarget | null {
  const chat =
    whatsappEnvelope.safeParse(action.resolved_input).data ??
    phoneEnvelope.safeParse(action.resolved_input).data;
  if (chat) return { kind: 'phone', value: chat.to, label: null };
  const input = ((action.request as { input?: unknown } | null)?.input ?? {}) as Record<
    string,
    unknown
  >;
  const email = action.targets.find((target) => target.startsWith('email:'));
  if (email) return { kind: 'email', value: email.slice('email:'.length), label: null };
  const resolved = (action.resolved_input as { to?: unknown } | null)?.to ?? input.to;
  const to = Array.isArray(resolved) ? resolved[0] : resolved;
  if (typeof to === 'string')
    return { kind: to.includes('@') ? 'email' : 'phone', value: to, label: null };
  const record =
    recordOf(input) ??
    action.targets.find((target) => target.startsWith('record:'))?.slice('record:'.length);
  return record ? { kind: 'record', value: record, label: labels.get(record) ?? null } : null;
}

function recordOf(input: Record<string, unknown>) {
  for (const key of ['id', 'record', 'recordId', 'about']) {
    const value = input[key];
    const id = Array.isArray(value) ? value[0] : value;
    if (typeof id === 'string' && isUuid(id)) return id;
  }
  return undefined;
}

/** The labels of the records these actions name. */
export async function targetLabels(
  tx: Tx,
  workspaceId: string,
  actions: readonly Pick<JobAction, 'kind' | 'resolved_input' | 'request' | 'targets'>[],
) {
  const ids = actions.flatMap((action) => {
    const target = actionTarget(action, new Map());
    return target?.kind === 'record' ? [target.value] : [];
  });
  if (!ids.length) return new Map<string, string | null>();
  const found = await tx<{ id: string; label: string | null }[]>`select id,label from records
    where workspace_id=${workspaceId} and id=any(${ids}::uuid[])`;
  return new Map(found.map(({ id, label }) => [id, label]));
}

/** Every ID the values an action saves point to: a linked record, or a member. */
function savedIds(value: unknown): string[] {
  if (typeof value === 'string') return isUuid(value) ? [value] : [];
  return value && typeof value === 'object' ? Object.values(value).flatMap(savedIds) : [];
}
const savedValues = (action: Pick<JobAction, 'request'>) =>
  (action.request as { input?: { values?: unknown } } | null)?.input?.values;

/** The names of what these actions' saved values point to. An ID that is gone has none. */
export async function savedNames(
  tx: Tx,
  workspaceId: string,
  actions: readonly Pick<JobAction, 'request'>[],
): Promise<(action: Pick<JobAction, 'request'>) => Record<string, string>> {
  const ids = [...new Set(actions.flatMap((action) => savedIds(savedValues(action))))];
  const found = ids.length
    ? await tx<{ id: string; name: string }[]>`
        select id,label as name from records
          where workspace_id=${workspaceId} and id=any(${ids}::uuid[]) and label is not null
        union all select user_id,name from retainer_workspace_members()
          where user_id=any(${ids}::uuid[]) and name is not null`
    : [];
  const names = new Map(found.map(({ id, name }) => [id, name]));
  return (action) =>
    Object.fromEntries(
      savedIds(savedValues(action)).flatMap((id) => {
        const name = names.get(id);
        return name ? [[id, name]] : [];
      }),
    );
}

/** What an assignment did with a result nobody knows, and what each can be settled as. */
export async function unknownItems(
  tx: Tx,
  workspaceId: string,
  jobId: string,
): Promise<AssignmentOpenItems['unknownActions']> {
  const unknown = (await unknownActions(tx, workspaceId, jobId)) as (JobAction & {
    created_at: Date;
  })[];
  const labels = await targetLabels(tx, workspaceId, unknown);
  const names = await savedNames(tx, workspaceId, unknown);
  return unknown.map((action) => ({
    id: action.id,
    tool: action.tool ?? action.operation,
    target: actionTarget(action, labels),
    input: withoutPageKeys((action.request as { input?: unknown } | null)?.input),
    names: names(action),
    since: action.created_at.toISOString(),
    // A function goes on by itself once its steps are settled. All a member can do is end it.
    outcomes: action.kind === 'function' ? ['dropped'] : ['done', 'not_done'],
  }));
}

/** The last things members told an assignment, newest first. */
export async function memberMessages(
  tx: Tx,
  workspaceId: string,
  jobId: string,
): Promise<AssignmentMessage[]> {
  const found = await tx<
    { id: string; payload: JobInput; received_at: Date; read: boolean }[]
  >`select id,payload,received_at,handled_at is not null or run_id is not null as read
    from assignment_inbox where workspace_id=${workspaceId} and assignment_id=${jobId} and kind='note'
    order by seq desc limit 20`;
  return found.map(({ id, payload, received_at: at, read }) => ({
    id,
    text: String(payload.text ?? ''),
    by: (payload.author ?? payload.by) as AssignmentMessage['by'],
    at: at.toISOString(),
    read,
  }));
}

/** The last closed questions, newest first. */
export async function closedQuestions(
  tx: Tx,
  workspaceId: string,
  jobId: string,
): Promise<AssignmentAnswer[]> {
  const found = await tx<
    {
      id: string;
      question: string;
      answer: { text?: string; option?: string } | null;
      recipient_user_id: string;
      name: string | null;
      created_at: Date;
      closed_at: Date;
    }[]
  >`select q.id,q.question,q.answer,q.recipient_user_id,u.name,q.created_at,q.closed_at
    from assignment_questions q left join retainer_workspace_members() u on u.user_id=q.recipient_user_id
    where q.workspace_id=${workspaceId} and q.assignment_id=${jobId} and q.closed_at is not null
    order by q.closed_at desc,q.id desc limit 20`;
  return found.map((row) => ({
    id: row.id,
    question: row.question,
    recipient: { id: row.recipient_user_id, name: row.name },
    answer: row.answer?.text ?? row.answer?.option ?? null,
    askedAt: row.created_at.toISOString(),
    closedAt: row.closed_at.toISOString(),
  }));
}

const FAILURES: Record<string, string> = {
  invalid_stop_rule:
    'The stop rule cannot be checked. Fix the filter and publish the agent to resume.',
  model_budget: 'The model budget ran out. Check the conversation and take over.',
  stop_rule: 'The record matches the agent’s stop rule, so no run starts.',
  limit_reached: 'The run used up a limit of the agent.',
  person_stopped: 'A member stopped it.',
  agent_archived: 'The agent was archived.',
  focus_deleted: 'The record it was about was deleted.',
};

/** What a test's one run came to, read from how the assignment ended. */
export async function testResult(
  tx: Tx,
  workspaceId: string,
  row: AssignmentRow,
): Promise<AssignmentTest | null> {
  if (!row.test) return null;
  if (!row.ended_at) return { ending: null, failure: null };
  const ending = row.test.ending as Record<string, unknown> | undefined;
  if (row.state !== 'done' || !ending) {
    const code = row.state_reason ?? 'run_failed';
    const [run] = await tx<{ log_line: string | null }[]>`select log_line from assignment_runs
      where workspace_id=${workspaceId} and assignment_id=${row.id} order by number desc limit 1`;
    return {
      ending: null,
      failure: { code, message: run?.log_line ?? FAILURES[code] ?? 'The run failed.' },
    };
  }
  if (ending.kind === 'ask') {
    const to = String(ending.to ?? '');
    const [recipient] = await tx<{ id: string; name: string | null }[]>`
      select j.id,u.name from (select coalesce(nullif(${to},''),
          authority->>'questionRecipientUserId') as id from assignments
        where workspace_id=${workspaceId} and id=${row.id}) j
        left join retainer_workspace_members() u on u.user_id::text=j.id`;
    return {
      ending: {
        kind: 'ask',
        question: String(ending.question),
        options: (ending.options as string[] | undefined) ?? [],
        recipient: { id: recipient?.id ?? to, name: recipient?.name ?? null },
      },
      failure: null,
    };
  }
  if (ending.kind === 'wait')
    return {
      ending: {
        kind: 'wait',
        for: String(ending.for),
        // A routine gives a reason instead of a note.
        note: String(ending.note ?? ending.reason ?? ''),
        at: (ending.at as string | null | undefined) ?? null,
      },
      failure: null,
    };
  return { ending: ending as NonNullable<AssignmentTest['ending']>, failure: null };
}
