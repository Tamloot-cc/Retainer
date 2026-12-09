import type { McpServer } from '@modelcontextprotocol/server';
import { type JobDraftCard, type JobDraftInput, jobDraftInput } from '@retainer/shared';
import { z } from 'zod';
import type { BuildSurface } from '../../builds/service.js';
import type { Caller } from '../../caller.js';
import { AppError } from '../../errors.js';
import { run } from '../shared.js';

export interface JobDraftTools {
  capabilities(caller: Caller): Promise<object>;
  proposeDraft(caller: Caller, surface: BuildSurface, input: JobDraftInput): Promise<JobDraftCard>;
}

export function registerJobTools(
  server: McpServer,
  caller: Caller,
  jobs: JobDraftTools,
  surface: BuildSurface,
) {
  server.registerTool(
    'get_job_capabilities',
    {
      description:
        'Find the workspace objects, fields, account-bound tools, and available sandbox operations for a job plan.',
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => run(caller, 'read', () => jobs.capabilities(caller)),
  );
  server.registerTool(
    'prepare_job',
    {
      description:
        'Stage a TypeScript job plan for human review. For a one-off, resolve the focus record and show the Start card. For shared automation, send the plan to an admin for review. This tool cannot authorize work or start a job.',
      inputSchema: jobDraftInput,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (input) =>
      run(caller, 'write', () => {
        if (surface !== 'chat' && input.kind === 'one_off')
          throw new AppError(
            422,
            'job_chat_required',
            'prepare a one-off job in the Retainer web chat',
          );
        return jobs.proposeDraft(caller, surface, input);
      }),
  );
}
