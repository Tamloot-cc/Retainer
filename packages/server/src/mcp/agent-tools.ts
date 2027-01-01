import { cutText } from '@retainer/shared';
import type { RetainerToolHost, RetainerToolResult } from '../agent-sessions/tools.js';
import type { Sql } from '../db/client.js';
import { type InProcessMcpOptions, inProcessMcp, listTools } from './in-process.js';

/**
 * The workspace agent's Retainer tools are the MCP tools (agent spec §8.1):
 * same names, descriptions, input schemas, validation, services and error
 * bodies. The agent runtime reaches them through the API's tool endpoint,
 * which calls them here, in process, on an MCP server built for the agent's
 * caller, exactly as `/mcp` builds one for a connected agent.
 */
export function agentToolHost(sql: Sql, options: InProcessMcpOptions = {}): RetainerToolHost {
  const rpc = inProcessMcp(sql, options);

  return {
    async list(caller, names) {
      const tools = await listTools(rpc, caller);
      return names.map((name) => {
        const tool = tools.find((entry) => entry.name === name);
        if (!tool) throw new Error(`MCP tool ${name} is missing`);
        return { name, description: tool.description ?? '', inputSchema: tool.inputSchema };
      });
    },
    async call(caller, name, input): Promise<RetainerToolResult> {
      const result = await rpc(caller, 'tools/call', { name, arguments: input ?? {} });
      const content = (result.content ?? []) as { type: string; text?: string }[];
      const text = content
        .filter((part) => part.type === 'text')
        .map((part) => part.text ?? '')
        .join('\n');
      const structured = result.structuredContent as Record<string, unknown> | undefined;
      if (result.isError) {
        const body = (structured ?? safeJson(text)) as
          | { error?: { code?: unknown; message?: unknown; details?: Record<string, unknown> } }
          | undefined;
        const code = typeof body?.error?.code === 'string' ? body.error.code : 'invalid_input';
        const message = typeof body?.error?.message === 'string' ? body.error.message : text;
        const details = body?.error?.details;
        // These answers are only useful whole: the counts to choose from, or where a person decides.
        const whole = ['choice_required', 'person_required', 'trust_required'].includes(code);
        return {
          ok: false,
          error: {
            code,
            message,
            ...(details && { details: whole ? details : boundedDetails(details) }),
          },
        };
      }
      return { ok: true, output: structured ?? safeJson(text) ?? text };
    },
  };
}

/** The most characters of JSON an error's details take. With its message they fit a model's log. */
const DETAILS_MAX = 3000;

/**
 * What an error says beside its message, small enough for a prompt: the field,
 * the allowed values, the expected format. The caller's own request made it, so
 * it holds what `/mcp` would answer this caller. Long lists and texts are cut
 * and say so, before anything is left out.
 */
export function boundedDetails(details: Record<string, unknown>): Record<string, unknown> {
  if (JSON.stringify(details).length <= DETAILS_MAX) return details;
  for (const items of [50, 25, 10, 5, 2]) {
    const shorter = (value: unknown): unknown => {
      if (typeof value === 'string')
        return value.length > 300 ? `${cutText(value, 300)}… (cut)` : value;
      if (Array.isArray(value))
        return [
          ...value.slice(0, items).map(shorter),
          ...(value.length > items ? [`… and ${value.length - items} more`] : []),
        ];
      if (value && typeof value === 'object')
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shorter(item)]));
      return value;
    };
    const cut = shorter(details) as Record<string, unknown>;
    if (JSON.stringify(cut).length <= DETAILS_MAX) return cut;
  }
  return { truncated: true, text: cutText(JSON.stringify(details), DETAILS_MAX / 2) };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
