import type {
  Actor,
  CustomerChannel,
  CustomerFinish,
  CustomerModel,
  CustomerOutcome,
  CustomerTranscript,
  VoiceAgentDefinition,
} from '@retainer/shared';
import type { StaffBinding } from '../db/platform-admin.js';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { customerUnauthorized } from '../voice-agent-runtime/credentials.js';
import type { CustomerScope } from './scope.js';
import { type CustomerAuthority, loadCustomerVersion, type VoiceAgents } from './service.js';

export type Slot = {
  start: string;
  end: string;
  accountOwner: string;
  calendar?: boolean;
  records?: string[];
};
export type ConversationRow = {
  id: string;
  workspace_id: string;
  agent_id: string | null;
  version_id: string | null;
  line_id: string | null;
  line_closed_to_ingress: boolean;
  preview_by: Actor | null;
  preview_definition: VoiceAgentDefinition | null;
  tester_person_id: string | null;
  tester_staff: StaffBinding | null;
  channel: CustomerChannel;
  caller_number: string | null;
  direction: 'inbound' | 'outbound';
  provider_call_sid: string | null;
  called_record_id: string | null;
  from_number_id: string | null;
  goal: string | null;
  job_id: string | null;
  job_action_id: string | null;
  hangup_reason: 'machine' | 'stopped' | null;
  status: 'waiting' | 'ringing' | 'open' | 'ended' | 'logged' | 'log_failed' | 'missed';
  admission_hash: string | null;
  token_hash: string | null;
  admission_expires_at: Date;
  deadline: Date;
  model: CustomerModel;
  scope: CustomerScope | null;
  brief: unknown[] | null;
  slots: Record<string, Slot>;
  text_history: CustomerTranscript;
  turns: number;
  started_at: Date | null;
  ended_at: Date | null;
  finish: CustomerFinish | null;
  outcome: CustomerOutcome | null;
  event_id: string | null;
  created_at: Date;
};

export async function lockConversation(tx: Tx, id: string) {
  const [row] = await tx<
    ConversationRow[]
  >`select * from customer_conversations where id = ${id} for no key update`;
  if (!row) throw customerUnauthorized();
  return row;
}

/** What this conversation's agent does, and the accounts it may use on the line it came in on. */
export async function conversationVersion(
  tx: Tx,
  row: ConversationRow,
): Promise<{ definition: VoiceAgentDefinition; contracts: CustomerAuthority }> {
  if (row.preview_definition)
    return { definition: row.preview_definition, contracts: { tools: {}, owners: {} } };
  if (!row.version_id) throw new Error('Conversation has no version');
  const version = await loadCustomerVersion(tx, row.version_id);
  const { line_id: lineId } = row;
  const limited = Object.values(version.contracts.owners ?? {}).filter(
    ({ inboundLines }) => lineId && inboundLines && !inboundLines.includes(lineId),
  );
  if (!lineId || !limited.length) return version;
  const [line] = await tx<{ account_owners: string[] }[]>`select account_owners
    from voice_agent_lines where workspace_id=${row.workspace_id} and id=${lineId}`;
  for (const owner of limited)
    if (line?.account_owners.includes(owner.id))
      owner.inboundLines = [...(owner.inboundLines ?? []), lineId];
  return version;
}

/** Whether recording maintenance owns the call's event logging. */
export async function callRecordingLogsEvent(tx: Tx, id: string) {
  const [recording] = await tx<
    { status: string }[]
  >`select status from recordings where id = ${id} and source = 'call'`;
  return !!recording && ['sealed', 'joined', 'failed', 'discarded'].includes(recording.status);
}

export const customerActor = (row: ConversationRow, name: string): Actor => ({
  type: 'agent',
  id: row.agent_id ?? row.id,
  name,
  via: `voice_agent:${row.version_id ?? 'preview'}:${row.id}`,
});

/** Minutes of the day's budget outbound calls leave to people calling in. */
const INBOUND_MINUTES = 30;

/** Whether the deployment's phone budget has room for a call. The caller holds its lock. */
export async function phoneBudgetLeft(
  tx: Tx,
  seconds: number,
  options: Pick<VoiceAgents['options'], 'limits'>,
) {
  const [used] = await tx<{ seconds: string }[]>`
    select retainer_customer_phone_seconds()::text as seconds`;
  const limit = (options.limits?.deploymentCallMinutes ?? 1200) * 60;
  return Number(used?.seconds ?? 0) + seconds <= limit;
}

/** The runtime's model, with the agent's own voice when the runtime offers it. */
export function voiceModel(
  runtime: NonNullable<VoiceAgents['options']['voice']>,
  { voice: { voice } }: VoiceAgentDefinition,
) {
  return voice && runtime.voices?.includes(voice) ? { ...runtime.model, voice } : runtime.model;
}

export async function cutoffs(
  tx: Tx,
  workspace: string,
  channel: CustomerChannel,
  seconds: number,
  options: Pick<VoiceAgents['options'], 'limits'>,
  direction: 'inbound' | 'outbound' = 'inbound',
) {
  await tx`select pg_advisory_xact_lock(17235, hashtext(${workspace}))`;
  const [usage] = await tx<{ active: number; seconds: number; replies: number }[]>`
    select count(*) filter (where (status = 'open' and deadline > now())
        or (status = 'ringing' and least(deadline, admission_expires_at) > now()))::int as active,
      coalesce(sum(greatest(0, extract(epoch from (
        case when ended_at is not null then ended_at
          when status = 'ringing' and admission_expires_at <= now() then created_at
          else deadline end - greatest(created_at, date_trunc('day', now(), 'UTC')))))),0)::int as seconds,
      coalesce(sum(turns) filter (where line_id is null and created_at >= date_trunc('day', now(), 'UTC')),0)::int
        + (select count(*) from customer_messages m where m.workspace_id = ${workspace}
            and m.dispatched_at >= date_trunc('day', now(), 'UTC'))::int as replies
    from customer_conversations where workspace_id = ${workspace} and channel = ${channel}
      and created_at >= date_trunc('day', now(), 'UTC') - interval '1 day'
      and greatest(created_at, deadline, ended_at) >= date_trunc('day', now(), 'UTC')`;
  let places = options.limits?.simultaneousCalls ?? 3;
  let minutes = options.limits?.callMinutes ?? 120;
  if (direction === 'outbound') {
    // One place and part of the day stay free for people calling in.
    places = Math.max(1, places - 1);
    minutes -= Math.min(INBOUND_MINUTES, minutes / 4);
  }
  if (
    channel === 'voice' &&
    ((usage?.active ?? 0) >= places || (usage?.seconds ?? 0) + seconds > minutes * 60)
  )
    throw new AppError(429, 'customer_call_limit', 'The workspace call limit has been reached');
  if (channel === 'text' && (usage?.replies ?? 0) >= (options.limits?.replies ?? 500))
    throw new AppError(429, 'customer_reply_limit', 'The workspace reply limit has been reached');
}

/** A WhatsApp message conversation, as opposed to a call or a typed preview. */
export const isLineText = (row: Pick<ConversationRow, 'line_id' | 'channel'>) =>
  !!row.line_id && row.channel === 'text';

/** True when the workspace's daily reply limit is reached; other limits still throw. */
export async function replyLimitReached(
  tx: Tx,
  workspace: string,
  options: Pick<VoiceAgents['options'], 'limits'>,
) {
  try {
    await cutoffs(tx, workspace, 'text', 0, options);
    // The operator's guard across workspaces, serialized deployment-wide.
    await tx`select pg_advisory_xact_lock(17238, 0)`;
    const [deployment] = await tx<{ replies: string }[]>`
      select retainer_customer_deployment_replies()::text as replies`;
    return Number(deployment?.replies ?? 0) >= (options.limits?.deploymentReplies ?? 5000);
  } catch (error) {
    if (error instanceof AppError && error.code === 'customer_reply_limit') return true;
    throw error;
  }
}

/** One conversation's model usage for one job, as an `ai_usage` row. */
export async function recordUsage(
  tx: Tx,
  row: ConversationRow,
  usage: NonNullable<CustomerFinish['usage']> | undefined,
  input: { partial: boolean; replies?: number; seconds?: number },
) {
  if (!usage) return;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  await tx`insert into ai_usage
    (workspace_id,kind,customer_conversation_id,attempt,model,input_tokens,output_tokens,
     cache_read_tokens,cache_write_tokens,usage,partial)
    values (${row.workspace_id},'voice_agent',${row.id},greatest(1,${row.turns}),${row.model.model},
      ${usage.inputTokens},${usage.outputTokens},${usage.cacheReadTokens ?? 0},${cacheWrite},${tx.json(
        {
          ...usage,
          // Anthropic's own shape. The cost report needs both lifetimes to price a cache write.
          ...(cacheWrite && {
            cache_creation: { ephemeral_5m_input_tokens: cacheWrite, ephemeral_1h_input_tokens: 0 },
          }),
          ...(usage.webSearches && {
            server_tool_use: { web_search_requests: usage.webSearches },
          }),
          channel: row.channel,
          ...(input.seconds === undefined
            ? { replies: input.replies ?? 0 }
            : { seconds: input.seconds }),
        },
      )},${input.partial})`;
}
