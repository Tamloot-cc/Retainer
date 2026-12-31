import type { CustomerChannel, CustomerFinish, CustomerModel } from '@retainer/shared';
import type { Tx } from '../db/tx.js';

/** One conversation's model usage for one assignment, as an `ai_usage` row. */
export async function recordUsage(
  tx: Tx,
  row: {
    id: string;
    workspace_id: string;
    turns: number;
    model: CustomerModel;
    channel?: CustomerChannel;
  },
  usage: NonNullable<CustomerFinish['usage']> | undefined,
  input: { partial: boolean; replies?: number; seconds?: number },
) {
  if (!usage) return;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  await tx`insert into ai_usage
    (workspace_id,kind,customer_conversation_id,attempt,model,input_tokens,output_tokens,
     cache_read_tokens,cache_write_tokens,usage,partial)
    values (${row.workspace_id},'conversation',${row.id},greatest(1,${row.turns}),${row.model.model},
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
          channel: row.channel ?? 'voice',
          ...(input.seconds === undefined
            ? { replies: input.replies ?? 0 }
            : { seconds: input.seconds }),
        },
      )},${input.partial})`;
}
