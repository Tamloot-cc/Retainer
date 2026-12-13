import type { CustomerActionResult, CustomerConversationDetail } from '@retainer/shared';
import type { Caller } from '../caller.js';
import type { Sql } from '../db/client.js';
import { inWorkspace } from '../db/tx.js';
import { notFound } from '../errors.js';
import { customerActionOutcome } from '../memory/event-links.js';
import { lineTranscript } from './lines.js';
import { type ConversationRow, isLineText } from './row.js';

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
          select sum(input_tokens)::text as input, sum(output_tokens)::text as output
          from ai_usage where customer_conversation_id = ${id}`
      : [];
    const usage = used?.input
      ? { inputTokens: Number(used.input), outputTokens: Number(used.output) }
      : row.finish?.usage;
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
      summary: hidden ? '' : (row.finish?.summary ?? ''),
      brief: hidden ? null : row.brief,
      transcript: hidden
        ? []
        : messages
          ? await lineTranscript(tx, id)
          : (row.finish?.transcript ?? []),
      actions: actions.map(({ key, name, created_at, input, result, outcome }) => ({
        key,
        name,
        at: created_at.toISOString(),
        input,
        result: outcome && { ...result, outcome },
      })),
      trace: hidden ? null : (row.finish?.trace ?? null),
      usage: usage ?? null,
    };
  });
}
