import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  prepareEnrollmentSchema,
  prepareRunSchema,
  type RoutineActions,
} from '../../builds/routine-actions.js';
import type { BuildSurface } from '../../builds/service.js';
import type { Caller } from '../../caller.js';
import {
  checkAnswer,
  previewInputSchema,
  proposeInputSchema,
  type Routines,
  sourceInputSchema,
} from '../../routines/service.js';
import { run } from '../shared.js';

/** Waits briefly for a sandbox job, so most checks answer in one call (routines spec §5.1). */
async function settle<T extends { status?: string }>(read: () => Promise<T>, seconds: number) {
  const until = Date.now() + seconds * 1000;
  let job = await read();
  while (['queued', 'running'].includes(job.status ?? '') && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    job = await read();
  }
  return job;
}

const wait = z
  .number()
  .int()
  .min(0)
  .max(20)
  .default(15)
  .describe('Seconds to wait for the sandbox before answering with a job to poll.');

/**
 * Routine tools for agents (routines spec §5.2): what exists, a check, a
 * dry run and a proposal. An agent can never approve: a person does, in the
 * app or with an admin key.
 */
export function registerRoutineTools(
  server: McpServer,
  routines: Routines,
  caller: Caller,
  preparation?: { actions: RoutineActions; surface: BuildSurface },
) {
  server.registerTool(
    'get_routine_capabilities',
    {
      description:
        'Start here before writing a routine. Returns what this workspace has for routines: objects and fields (by key), installed tools with their effect, whether a model is available, the time zone, triggers, limits, the gap codes for your report, and the SDK types (a .d.ts) routine code is checked against.',
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => run(caller, 'read', () => routines.capabilities(caller)),
  );
  server.registerTool(
    'validate_routine',
    {
      description:
        'Check a routine before proposing it: the manifest completely (objects, fields, filters, cron, tools, model), the code for imports and main, then a full TypeScript type-check in the sandbox. Answers valid with problems that point at the manifest path or code line:column, and a sourceId for the checked manifest and code (pass it to preview_routine and propose_routine or prepare_build instead of sending them again); if the sandbox is still working, poll get_routine_job with the jobId.',
      inputSchema: sourceInputSchema.extend({ wait }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ wait: seconds, ...input }) =>
      run(
        caller,
        'read',
        async () => {
          const result = await routines.validate(caller, input);
          if (!('jobId' in result) || result.valid !== null) return result;
          return checkAnswer(await settle(() => routines.getJob(caller, result.jobId), seconds));
        },
        (result) => (result as { valid?: boolean | null }).valid === false,
      ),
  );
  server.registerTool(
    'preview_routine',
    {
      description:
        'Dry-run a routine on up to five recent records that match its trigger and pass its condition with their current values. For an enrollment, give sampleInput for its first run. Pass the sourceId from validate_routine, or the manifest and code. Nothing is written and no tool is called: each run lists the writes and tool calls the code tried (a tool call ends that dry run). Answers how many distinct records are eligible (one run for a schedule without an object) and a previewId; read the runs with get_routine_preview. The previewId is null, with done true, when no record is eligible, so there is nothing to dry-run.',
      inputSchema: previewInputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (input) => run(caller, 'read', () => routines.preview(caller, input)),
  );
  server.registerTool(
    'propose_routine',
    {
      description:
        "Submit a routine proposal explicitly for existing automation. For interactive builds, use prepare_build and ask the person to Propose in Retainer. It must have passed validate_routine against the workspace's current types; pass its sourceId, or the manifest and code. Pass the person's description in their words, a one-sentence summary, and an honest report: verdict full, partial (list each gap with a gap code and what would fix it) or not_possible. Pass routineId to propose a new version of an existing routine. A proposal does nothing until an admin approves it.",
      inputSchema: proposeInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    (input) => run(caller, 'write', () => routines.propose(caller, input)),
  );
  registerRoutineHistoryTools(server, routines, caller);
  if (preparation) {
    const { actions, surface } = preparation;
    server.registerTool(
      'prepare_enrollment',
      {
        description:
          'Prepare a browser review link for an approved enrollment on 1–20 exact records with checked input. Share the link so the person can review and press Start. Queues nothing.',
        inputSchema: prepareEnrollmentSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      (input) =>
        run(caller, 'read', () =>
          actions.prepare(caller, surface, { kind: 'enrollment', ...input }),
        ),
    );
    server.registerTool(
      'prepare_routine_run',
      {
        description:
          'Prepare a browser review link for an active approved manual routine on 1–50 exact records. Find the routine and records first. Queues nothing. Share the link so the person can review and press Run routine.',
        inputSchema: prepareRunSchema,
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      (input) =>
        run(caller, 'read', () => actions.prepare(caller, surface, { kind: 'run', ...input })),
    );
  }
}

/** Stored results remain readable after the legacy runner is retired. */
export function registerRoutineHistoryTools(server: McpServer, routines: Routines, caller: Caller) {
  server.registerTool(
    'get_routine_preview',
    {
      description:
        "A preview's dry runs: each run's status, result and the calls it tried, in order.",
      inputSchema: z.strictObject({ previewId: z.uuid(), wait }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ previewId, wait: seconds }) =>
      run(caller, 'read', async () => {
        const until = Date.now() + seconds * 1000;
        let preview = await routines.getPreview(caller, previewId);
        while (!preview.done && Date.now() < until) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          preview = await routines.getPreview(caller, previewId);
        }
        return preview;
      }),
  );
  server.registerTool(
    'get_routine_job',
    {
      description:
        'Poll a sandbox job from validate_routine (a check) or any routine run, by its ID.',
      inputSchema: z.strictObject({ jobId: z.uuid(), wait }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ jobId, wait: seconds }) =>
      run(caller, 'read', async () => {
        const job = await settle(() => routines.getJob(caller, jobId), seconds);
        return job.mode === 'check' ? { ...job, ...checkAnswer(job) } : job;
      }),
  );
  server.registerTool(
    'list_routines',
    {
      description:
        "The workspace's routines: status, what each does, held runs and proposals waiting for review.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => run(caller, 'read', () => routines.list(caller)),
  );
  server.registerTool(
    'get_routine',
    {
      description: 'One routine: its versions (manifest, code, facts, report) and recent runs.',
      inputSchema: z.strictObject({ id: z.uuid() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ id }) => run(caller, 'read', () => routines.get(caller, id)),
  );
  server.registerTool(
    'get_routine_run',
    {
      description: 'Read one routine run with its status and recorded result.',
      inputSchema: z.strictObject({ routineId: z.uuid(), runId: z.uuid() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ routineId, runId }) => run(caller, 'read', () => routines.getRun(caller, routineId, runId)),
  );
  server.registerTool(
    'list_enrollments',
    {
      description:
        'List enrollments for one routine or record, including status and the next wake-up.',
      inputSchema: z.union([
        z.strictObject({ routineId: z.uuid() }),
        z.strictObject({ recordId: z.uuid() }),
      ]),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (target) => run(caller, 'read', () => routines.enrollments.list(caller, target)),
  );
  server.registerTool(
    'get_enrollment',
    {
      description: 'Read an enrollment with its outcome, state and run log.',
      inputSchema: z.strictObject({ id: z.uuid() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ id }) => run(caller, 'read', () => routines.enrollments.get(caller, id)),
  );
}
