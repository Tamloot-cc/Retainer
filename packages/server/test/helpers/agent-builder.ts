import { setTimeout as delay } from 'node:timers/promises';
import Anthropic from '@anthropic-ai/sdk';
import { type ModelUsage, modelUsd } from '../../src/agents/prices.js';
import type { McpTestClient } from './app.js';

type BuilderClient = Pick<McpTestClient, 'listTools' | 'getInstructions'> & {
  call(name: string, args: Record<string, unknown>): Promise<{ body: unknown; isError: boolean }>;
};

const MODEL = 'claude-sonnet-5-6';
export const usageOf = (model: string, usage: Anthropic.Usage): ModelUsage => ({
  model,
  inputTokens: usage.input_tokens,
  outputTokens: usage.output_tokens,
  cacheReadTokens: usage.cache_read_input_tokens ?? 0,
  cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
});

export type Built = {
  tools: number;
  turns: number;
  usd: number;
  calls: { tool: string; error?: unknown }[];
  said: string;
};

/** An outside agent: a real model with every MCP tool of a member's app, and nothing else. */
export function outsideBuilder(client: BuilderClient, maxTurns = 90) {
  const messages: Anthropic.MessageParam[] = [];
  return async (request: string): Promise<Built> => {
    const anthropic = new Anthropic({ maxRetries: 5 });
    // The Messages API takes no union at the top of a tool's input, and MCP does.
    const tools = (await client.listTools()).tools.filter(
      ({ inputSchema }) => !('oneOf' in inputSchema || 'anyOf' in inputSchema),
    );
    messages.push({ role: 'user', content: request });
    const built: Built = { tools: tools.length, calls: [], said: '', turns: 0, usd: 0 };
    while (built.turns < maxTurns) {
      built.turns++;
      const answer = await anthropic.messages
        .stream({
          model: MODEL,
          max_tokens: 32_000,
          cache_control: { type: 'ephemeral' },
          system: client.getInstructions() ?? '',
          tools: tools.map(({ name, description, inputSchema }) => ({
            name,
            description: description ?? '',
            input_schema: inputSchema as Anthropic.Tool.InputSchema,
          })),
          messages,
        })
        .finalMessage();
      built.usd += modelUsd(usageOf(MODEL, answer.usage), MODEL);
      messages.push({ role: 'assistant', content: answer.content });
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const block of answer.content) {
        if (block.type === 'text') built.said = block.text;
        if (block.type !== 'tool_use') continue;
        const { body, isError } = await client.call(
          block.name,
          block.input as Record<string, unknown>,
        );
        built.calls.push({ tool: block.name, ...(isError && { error: body }) });
        results.push({
          type: 'tool_result',
          tool_use_id: block.id,
          content: typeof body === 'string' ? body : JSON.stringify(body),
          is_error: !!isError,
        });
      }
      if (!results.length) return built;
      messages.push({ role: 'user', content: results });
      // A test takes a while, and an app's own round trip is slower than this one.
      await delay(3_000);
    }
    throw new Error(`the builder did not finish: ${JSON.stringify(built)}`);
  };
}
