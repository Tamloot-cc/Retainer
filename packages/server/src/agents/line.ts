import {
  AGENT_READ_TOOLS,
  AGENT_WRITE_TOOLS,
  type AgentDefinition,
  type AgentManifest,
  type AgentRunTool,
  type CustomerActionResult,
  type CustomerTool,
} from '@retainer/shared';
import type { Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { requestHash } from '../idempotency.js';
import { readAction } from '../job-runtime/actions.js';
import { admitJob, lockJobAdmission } from '../job-runtime/authority.js';
import { saveDecision } from '../job-runtime/decisions.js';
import type { JobAction, Json } from '../job-runtime/types.js';
import type { ListedTool } from './extension-tools.js';
import { type AgentRun, Pending } from './run.js';
import { type DecideContext, decideCall, toolFailure, toolOutput } from './tools.js';

/**
 * Tools during a phone call (agents-rebuild-step-3 §6.4). What the voice asks
 * for is a decision of the call's own lease, with one action, so it goes
 * through the same log, access and limits as an answer of the model.
 */

/** How long the person on the phone waits for a tool. Always under the voice runtime's 20 seconds. */
export const LINE_WAIT_MS = 8_000;

/** `key` is the voice runtime's own for the request, so asking again finds what was saved. */
export type LineRequest = { key: string; tool: string; input: unknown };

export type LineTools = {
  definition: AgentDefinition;
  manifest: AgentManifest | null;
  extensions: readonly ListedTool[];
};

/** What the agent's voice may use: only what `channels.phone.tools` names. */
export function onTheLine({ definition, manifest, extensions }: LineTools): LineTools {
  const allowed = new Set(definition.channels.phone?.tools ?? []);
  return {
    definition: {
      ...definition,
      tools: [...AGENT_READ_TOOLS, ...AGENT_WRITE_TOOLS].filter((name) => allowed.has(name)),
      extensionTools: definition.extensionTools?.filter(
        ({ name, codeOnly }) => !codeOnly && allowed.has(name),
      ),
    },
    manifest: manifest && {
      ...manifest,
      tools: manifest.tools.filter(({ name }) => allowed.has(name)),
    },
    extensions: extensions.filter(
      ({ name, codeOnly, tool }) => !codeOnly && tool.effect !== 'send' && allowed.has(name),
    ),
  };
}

/** The tools as the voice runtime takes them. It passes `parameters` on as they are. */
export const spokenTools = (
  tools: readonly AgentRunTool[],
  allowed: readonly string[],
): CustomerTool[] =>
  tools
    .filter(({ name }) => allowed.includes(name))
    .map(({ name, description, inputSchema }) => ({
      name,
      description: description.slice(0, 1000),
      parameters: inputSchema as CustomerTool['parameters'],
      effect: 'write',
    }));

/** Saves the request, or finds it saved. Under the assignment's lock, so it is saved once. */
async function asked(
  tx: Tx,
  run: AgentRun,
  { key, tool, input }: LineRequest,
  tools: LineTools,
): Promise<JobAction> {
  const { lease } = run;
  const hash = requestHash({ key, tool, input });
  const saved = async () => {
    const [row] = await tx<{ id: string; hash: string }[]>`
      select a.id,d.request_hash as hash from job_actions a
        join job_decisions d on d.workspace_id=a.workspace_id and d.id=a.decision_id
      where a.workspace_id=${lease.workspaceId} and a.job_id=${lease.jobId}
        and d.run_id=${lease.runId} and a.tool_call_id=${key}`;
    if (row && row.hash !== hash)
      throw new AppError(409, 'idempotency_conflict', 'This key was used for another request.');
    return row && readAction(tx, lease.workspaceId, lease.jobId, row.id);
  };
  // What was asked for before is told also when nothing new may be done.
  const before = await saved();
  if (before) return before;
  await lockJobAdmission(tx, lease);
  await admitJob(tx, lease);
  const meanwhile = await saved();
  if (meanwhile) return meanwhile;
  const line = onTheLine(tools);
  const context: DecideContext = {
    workspaceId: lease.workspaceId,
    jobId: lease.jobId,
    definition: line.definition,
    extensions: line.extensions,
    manifest: line.manifest,
  };
  const allowed = tools.definition.channels.phone?.tools?.includes(tool);
  const { call } = allowed
    ? await decideCall(tx, context, { id: key, tool, input })
    : {
        call: {
          operation: { kind: 'agent_tool' as const, operation: tool, effect: 'read' as const },
          input: input as Json,
          call: { tool, id: key },
          refused: {
            code: 'invalid_input',
            result: { message: `There is no tool named ${tool} on this call.` } as Json,
          },
        },
      };
  const [last] = await tx<{ number: number }[]>`select coalesce(max(number),0) as number
    from job_decisions where workspace_id=${lease.workspaceId} and run_id=${lease.runId}`;
  const decision = await saveDecision(tx, lease, {
    number: (last?.number ?? 0) + 1,
    hash,
    calls: [call],
    inboxSeq: '0',
    own: true,
  });
  const [action] = decision.calls;
  if (!action) throw new Error('a decision on the line has no action');
  return action;
}

/** What the voice is told. An unknown result is never repeated, so it is told as one. */
function answer(action: JobAction): CustomerActionResult {
  if (action.status === 'done') {
    const output = toolOutput(action);
    const waits =
      action.effect_class !== 'read' && JSON.stringify(output ?? null).includes('"pending_review"');
    return {
      outcome: waits ? 'pending_review' : 'done',
      output: (output && typeof output === 'object' && !Array.isArray(output)
        ? output
        : { result: output }) as Record<string, unknown>,
    };
  }
  if (action.status === 'failed')
    return { outcome: 'refused', reason: toolFailure(action).message };
  return {
    outcome: 'unknown',
    reason:
      'It is still running, or nobody knows yet whether it happened. Do not ask for it again. Say that the team will confirm.',
  };
}

export async function askOnTheLine(
  ports: { run: AgentRun; tools(tx: Tx): Promise<LineTools>; wait?: number },
  request: LineRequest,
): Promise<CustomerActionResult> {
  const { run } = ports;
  const until = Date.now() + (ports.wait ?? LINE_WAIT_MS);
  const action = await run.tx(async (tx) => asked(tx, run, request, await ports.tools(tx)));
  if (action.status === 'done' || action.status === 'failed') return answer(action);
  let refused: AppError | undefined;
  try {
    return answer(await run.carryOut(action.id, until));
  } catch (error) {
    // Its agent may have been paused after a part of it was done.
    if (error instanceof AppError && error.status < 500) refused = error;
    else if (!(error instanceof Pending)) throw error;
  }
  // The voice goes on without it, so its result is an event for whoever continues the work.
  const { workspaceId, jobId } = run.lease;
  return answer(
    await run.tx(async (tx) => {
      const now = await readAction(tx, workspaceId, jobId, action.id, true);
      if (refused && now.dispatch_state === 'reserved') throw refused;
      if (now.status === 'pending')
        await tx`update job_actions set request=request || '{"told":true}'::jsonb
          where workspace_id=${workspaceId} and id=${action.id}`;
      return now;
    }),
  );
}
