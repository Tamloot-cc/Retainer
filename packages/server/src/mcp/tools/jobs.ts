import type { McpServer } from '@modelcontextprotocol/server';
import {
  type JobActionView,
  type JobBulkPrepareInput,
  type JobBulkReviewLink,
  type JobDetail,
  type JobDraftCard,
  type JobDraftInput,
  type JobPlan,
  type JobPlanDetail,
  type JobPreviewInput,
  type JobPreviewReport,
  type JobRecordAction,
  type JobRunView,
  type JobState,
  type JobView,
  jobBulkPrepareInput,
  jobDraftInput,
  jobPreviewInput,
  jobState,
  type Page,
} from '@retainer/shared';
import { z } from 'zod';
import type { BuildSurface } from '../../builds/service.js';
import type { Caller } from '../../caller.js';
import { AppError } from '../../errors.js';
import { run } from '../shared.js';

const pagination = {
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(512).optional(),
};
const readOnly = { readOnlyHint: true, openWorldHint: false };
const pageInput = z.strictObject(pagination);
type Pagination = z.output<typeof pageInput>;

export interface JobDraftTools {
  capabilities(caller: Caller): Promise<object>;
  listPlans(caller: Caller, page: Pagination): Promise<Page<JobPlan>>;
  plan(caller: Caller, id: string): Promise<JobPlanDetail>;
  recordActions(caller: Caller, objectTypeId: string): Promise<{ items: JobRecordAction[] }>;
  listJobs(
    caller: Caller,
    query: Pagination & { planId?: string; focusRecordId?: string; state?: JobState },
  ): Promise<Page<JobView>>;
  job(caller: Caller, id: string): Promise<JobDetail>;
  runs(caller: Caller, id: string, page: Pagination): Promise<Page<JobRunView>>;
  actions(caller: Caller, id: string, page: Pagination): Promise<Page<JobActionView>>;
  previewMcp(
    caller: Caller,
    planId: string,
    versionId: string,
    input: JobPreviewInput,
  ): Promise<JobPreviewReport>;
  getMcpPreview(
    caller: Caller,
    planId: string,
    versionId: string,
    previewId: string,
  ): Promise<JobPreviewReport>;
  stageBulkStartReview(
    caller: Caller,
    surface: BuildSurface,
    planId: string,
    input: JobBulkPrepareInput,
  ): Promise<JobBulkReviewLink>;
  proposeDraft(caller: Caller, surface: BuildSurface, input: JobDraftInput): Promise<JobDraftCard>;
  chatDraftStatus(caller: Caller, planId: string, versionId: string): Promise<object>;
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
    'list_job_plans',
    {
      description: 'List visible Jobs plans and their current approved versions.',
      inputSchema: pageInput,
      annotations: readOnly,
    },
    (input) => run(caller, 'read', () => jobs.listPlans(caller, input)),
  );
  server.registerTool(
    'get_job_plan',
    {
      description:
        'Read a plan, its visible versions, their validation and permissions, and its triggers.',
      inputSchema: z.strictObject({ planId: z.uuid() }),
      annotations: readOnly,
    },
    ({ planId }) => run(caller, 'read', () => jobs.plan(caller, planId)),
  );
  server.registerTool(
    'list_job_record_actions',
    {
      description: 'Find approved Jobs plans that can be started on records of this object type.',
      inputSchema: z.strictObject({ objectTypeId: z.uuid() }),
      annotations: readOnly,
    },
    ({ objectTypeId }) => run(caller, 'read', () => jobs.recordActions(caller, objectTypeId)),
  );
  server.registerTool(
    'list_jobs',
    {
      description: 'List visible jobs, optionally filtered by plan, focus record or state.',
      inputSchema: pageInput.extend({
        planId: z.uuid().optional(),
        focusRecordId: z.uuid().optional(),
        state: jobState.optional(),
      }),
      annotations: readOnly,
    },
    (input) => run(caller, 'read', () => jobs.listJobs(caller, input)),
  );
  server.registerTool(
    'get_job',
    {
      description: 'Read a job’s state, outcome, next wake-up, notes and open question.',
      inputSchema: z.strictObject({ jobId: z.uuid() }),
      annotations: readOnly,
    },
    ({ jobId }) => run(caller, 'read', () => jobs.job(caller, jobId)),
  );
  const jobPage = pageInput.extend({ jobId: z.uuid() });
  server.registerTool(
    'list_job_runs',
    {
      description:
        'Read the runs recorded for a job, including their state, log summary, and failure code.',
      inputSchema: jobPage,
      annotations: readOnly,
    },
    ({ jobId, ...page }) => run(caller, 'read', () => jobs.runs(caller, jobId, page)),
  );
  server.registerTool(
    'list_job_actions',
    {
      description: 'Read the outcomes of a job’s actions, including sends with unknown outcomes.',
      inputSchema: jobPage,
      annotations: readOnly,
    },
    ({ jobId, ...page }) => run(caller, 'read', () => jobs.actions(caller, jobId, page)),
  );
  if (surface === 'mcp' && caller.person?.check.kind === 'oauth') {
    const previewVersion = z.strictObject({ planId: z.uuid(), versionId: z.uuid() });
    server.registerTool(
      'preview_job_plan',
      {
        description:
          'Queue a dry run for an exact job plan version and sample input. It records reached effects without executing them.',
        inputSchema: jobPreviewInput.extend(previewVersion.shape),
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      ({ planId, versionId, ...sample }) =>
        run(caller, 'read', () => jobs.previewMcp(caller, planId, versionId, sample)),
    );
    server.registerTool(
      'get_job_preview',
      {
        description:
          'Read a job dry-run report, including incomplete coverage and planned effects.',
        inputSchema: previewVersion.extend({ previewId: z.uuid() }),
        annotations: readOnly,
      },
      ({ planId, versionId, previewId }) =>
        run(caller, 'read', () => jobs.getMcpPreview(caller, planId, versionId, previewId)),
    );
  }
  server.registerTool(
    'prepare_job_bulk_start',
    {
      description:
        'Prepare a browser review for an approved Jobs plan on the exact selected records. Share the review link so the person can check the version, records and input before starting. This tool queues no jobs.',
      inputSchema: jobBulkPrepareInput.extend({ planId: z.uuid() }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ planId, ...input }) =>
      run(caller, 'write', () => jobs.stageBulkStartReview(caller, surface, planId, input)),
  );
  server.registerTool(
    'prepare_job',
    {
      description:
        'Stage a TypeScript job plan for asynchronous validation. In chat, use get_job_draft_status on the returned version before saying it is ready for review. This tool cannot authorize work or start a job.',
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
  if (surface === 'chat')
    server.registerTool(
      'get_job_draft_status',
      {
        description:
          'Check validation of the exact job version you staged. Use start.expectedVersionId for a one-off or versionId for a shared draft. Repair invalid drafts using the returned diagnostics.',
        inputSchema: z.strictObject({ planId: z.uuid(), versionId: z.uuid() }),
        annotations: readOnly,
      },
      ({ planId, versionId }) =>
        run(caller, 'read', () => jobs.chatDraftStatus(caller, planId, versionId)),
    );
}
