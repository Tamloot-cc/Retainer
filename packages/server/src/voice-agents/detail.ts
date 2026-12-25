import {
  type CustomerActionResult,
  type CustomerConversationDetail,
  memberHandleIndex,
  type VoiceAgentDefinition,
} from '@retainer/shared';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, type Tx } from '../db/tx.js';
import { notFound } from '../errors.js';
import { customerActionOutcome } from '../memory/event-links.js';
import { withoutPageAddresses } from '../page-address.js';
import { memberReferences } from '../records/members.js';
import { conversationVersion } from './conversation.js';
import { actionBindings } from './definition.js';
import { lineTranscript } from './lines.js';
import { type ConversationRow, isLineText } from './row.js';

/** The people behind the member handles each action was given, such as `m2`. */
async function chosenMembers(
  tx: Tx,
  actions: readonly { name: string; input: Record<string, unknown> }[],
  definition: VoiceAgentDefinition | null,
) {
  const chosen = actions.map(({ name, input }) => {
    const action = definition?.actions.find((entry) => entry.name === name);
    if (action?.kind === 'find_times' && action.members) {
      const member = action.members[memberHandleIndex(action.members, input.member)];
      return member ? [[String(input.member), member.member] as const] : [];
    }
    return Object.values(action ? actionBindings(action) : {}).flatMap((binding) =>
      binding.source !== 'member'
        ? []
        : [input[binding.argument]].flat().flatMap((handle) => {
            const id = binding.members[memberHandleIndex(binding.members, handle)];
            return id ? [[String(handle), id.toLowerCase()] as const] : [];
          }),
    );
  });
  const names = await memberReferences(
    tx,
    chosen.flatMap((entries) => entries.map(([, id]) => id)),
  );
  return chosen.map((entries) =>
    entries.length
      ? Object.fromEntries(entries.map(([handle, id]) => [handle, names[id]?.name ?? '']))
      : undefined,
  );
}

/** An action's arguments, without the key of a page link it passed on. */
const shownInput = (input: Record<string, unknown>): Record<string, unknown> =>
  JSON.parse(withoutPageAddresses(JSON.stringify(input)));

/**
 * One conversation with what the agent knew, said and did (spec §11). Previews
 * are left out, as in the list. Deleting its event hides the content here too.
 */
export function readCustomerConversation(
  sql: Sql,
  caller: Caller,
  id: string,
): Promise<CustomerConversationDetail> {
  return inWorkspace(sql, caller.workspaceId, async (tx) => {
    const [row] = await tx<
      (ConversationRow & { agent_name: string | null; event_deleted: boolean })[]
    >`select c.*, a.name as agent_name, c.event_id is not null and not exists (
          select 1 from records e where e.id = c.event_id and e.deleted_at is null) as event_deleted
        from customer_conversations c
        left join voice_agents a on a.workspace_id = c.workspace_id and a.id = c.agent_id
        where c.id = ${id} and c.preview_by is null`;
    if (!row) throw notFound('customer conversation', { id });
    const hidden = row.event_deleted;
    const finish = hidden ? null : row.finish;
    const actions = hidden
      ? []
      : await tx<
          {
            key: string;
            name: string;
            created_at: Date;
            input: Record<string, unknown>;
            result: CustomerActionResult | null;
            outcome: CustomerActionResult['outcome'] | null;
          }[]
        >`select a.key, a.name, a.created_at, a.input, a.result, ${customerActionOutcome(tx)} as outcome
          from customer_action_calls a
          left join extension_jobs j on j.workspace_id = a.workspace_id and j.id = a.job_id
          where a.conversation_id = ${id} order by a.created_at, a.key`;
    const messages = isLineText(row);
    // Each message's reply used the model on its own, so their usage is added up.
    const [used] = messages
      ? await tx<{ input: string | null; output: string | null }[]>`
          select sum(input_tokens + cache_read_tokens + cache_write_tokens)::text as input, sum(output_tokens)::text as output
          from ai_usage where customer_conversation_id = ${id}`
      : [];
    const usage = used?.input
      ? { inputTokens: Number(used.input), outputTokens: Number(used.output) }
      : row.finish?.usage;
    const chosen = await chosenMembers(
      tx,
      actions,
      actions.length && row.version_id ? (await conversationVersion(tx, row)).definition : null,
    );
    return {
      id: row.id,
      agent: row.agent_id ? { id: row.agent_id, name: row.agent_name ?? '' } : null,
      versionId: row.version_id,
      channel: row.channel,
      direction: row.direction,
      callerNumber: row.caller_number,
      status: row.status,
      outcome: row.outcome,
      goal: hidden ? null : row.goal,
      createdAt: row.created_at.toISOString(),
      startedAt: row.started_at?.toISOString() ?? null,
      endedAt: row.ended_at?.toISOString() ?? null,
      eventId: row.event_id,
      summary: finish?.summary ?? '',
      brief: hidden ? null : row.brief,
      transcript: messages && !hidden ? await lineTranscript(tx, id) : (finish?.transcript ?? []),
      actions: actions.map(({ key, name, created_at, input, result, outcome }, index) => ({
        key,
        name,
        at: created_at.toISOString(),
        input: shownInput(input),
        ...(chosen[index] && { members: chosen[index] }),
        result: outcome && { ...result, outcome },
      })),
      trace: finish?.trace ?? null,
      usage: usage ?? null,
    };
  });
}
