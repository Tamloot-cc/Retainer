import {
  JOB_RUNTIME_LIMITS,
  type JobActionView,
  type JobAuthoringInput,
  type JobBulkPrepareInput,
  type JobBulkReview,
  type JobBulkReviewLink,
  type JobBulkStartInput,
  type JobBulkStartReceipt,
  type JobDetail,
  type JobDraftReference,
  type JobDraftReview,
  type JobDraftStatus,
  type JobHeldInput,
  type JobHeldResult,
  type JobPlan,
  type JobPlanAuthoring,
  type JobPlanDetail,
  type JobPlanJobsResult,
  type JobPlanKind,
  type JobPlanStats,
  type JobPlanVersion,
  type JobPlanVersionInput,
  type JobPrepareInput,
  type JobPreviewInput,
  type JobPreviewReport,
  type JobRecordAction,
  type JobRetryActionInput,
  type JobRunNowInput,
  type JobRunView,
  type JobStartInput,
  type JobStartReceipt,
  type JobState,
  type JobSweep,
  type JobTrigger,
  type JobTriggerInput,
  type JobTriggerPreview,
  type JobTriggerSource,
  type JobView,
  jobAnswerSchema,
  jobApproveInput,
  jobAuthoringInput,
  jobBulkPrepareInput,
  jobBulkReviewConfirmInput,
  jobBulkStartInput,
  jobConsentInput,
  jobDraftTriggerInput,
  jobHeldInput,
  jobNoteInput,
  jobPlanControlInput,
  jobPlanKind,
  jobPlanVersionInput,
  jobPrepareInput,
  jobPreviewInput,
  jobRetryActionInput,
  jobRunNowInput,
  jobStartInput,
  jobState,
  jobTriggerInput,
  jobTriggerPreviewInput,
  type Page,
  type PreparedJob,
  type PreparedJobBatch,
} from '@retainer/shared';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { requireScope } from '../../auth/middleware.js';
import type { BuildSurface } from '../../builds/service.js';
import type { Caller } from '../../caller.js';
import { AppError } from '../../errors.js';
import { idParam, limitParam, readBody, zodError } from '../../http/request.js';
import type { AppEnv } from '../../http/response.js';

type Pagination = { limit: number; cursor?: string };
type JobListQuery = Pagination & {
  planId?: string;
  focusRecordId?: string;
  state?: JobState;
  /** Only live jobs that carry an error (true) or that don't (false). */
  failing?: boolean;
  planKind?: JobPlanKind;
  /** Only jobs that ended (true) or that are still live (false). */
  ended?: boolean;
  /** Only jobs whose plan the caller can no longer see. */
  planHidden?: boolean;
};

/** The public job service used by both REST and the builder's tools. */
export interface JobsApi {
  capabilities(caller: Caller): Promise<object>;
  authoringPlan(
    caller: Caller,
    surface: BuildSurface,
    planId: string,
    draftId?: string,
  ): Promise<JobPlanAuthoring>;
  prepareDraft(caller: Caller, input: JobAuthoringInput, key?: string): Promise<JobDraftReference>;
  draftStatus(caller: Caller, surface: BuildSurface, id: string): Promise<JobDraftStatus>;
  reviewDraft(caller: Caller, id: string): Promise<JobDraftReview>;
  approveDraft(caller: Caller, id: string): Promise<{ versionId: string }>;
  publishDraft(
    caller: Caller,
    id: string,
    input: { allowAccess?: string | undefined; pendingWork?: 'drain' | 'discard' | undefined },
  ): Promise<{ versionId: string }>;
  declineDraft(caller: Caller, draftId: string): Promise<void>;
  decideDraftAccess(
    caller: Caller,
    id: string,
    action: 'request' | 'decline',
  ): Promise<{ status: string }>;
  restoreVersion(
    caller: Caller,
    plan: string,
    version: string,
    base: string,
    key?: string,
  ): Promise<JobDraftReference>;
  activateDraftTrigger(caller: Caller, id: string, index: number): Promise<{ triggerId: string }>;
  listPlans(caller: Caller, page: Pagination & { kind?: JobPlanKind }): Promise<Page<JobPlan>>;
  plan(caller: Caller, planId: string): Promise<JobPlanDetail>;
  createPlan(caller: Caller, kind: JobPlanKind): Promise<JobPlan>;
  createVersion(
    caller: Caller,
    planId: string,
    input: JobPlanVersionInput,
  ): Promise<JobPlanVersion>;
  consent(
    caller: Caller,
    planId: string,
    versionId: string,
    digest: string,
  ): Promise<JobPlanVersion>;
  withdrawConsent(caller: Caller, planId: string, versionId: string): Promise<void>;
  approve(
    caller: Caller,
    planId: string,
    versionId: string,
    expectedActiveVersionId: string | null,
  ): Promise<JobPlanVersion>;
  archive(caller: Caller, planId: string): Promise<Pick<JobPlan, 'id' | 'status'>>;
  pause(
    caller: Caller,
    planId: string,
    expectedVersionId: string,
    paused: boolean,
  ): Promise<JobPlan>;
  held(caller: Caller, planId: string, input: JobHeldInput): Promise<JobHeldResult>;
  runNow(
    caller: Caller,
    planId: string,
    input: JobRunNowInput,
    key: string,
  ): Promise<JobStartReceipt>;
  withdrawVersion(caller: Caller, planId: string, versionId: string): Promise<JobPlanVersion>;
  addTrigger(caller: Caller, planId: string, input: JobTriggerInput): Promise<JobTrigger>;
  previewTrigger(
    caller: Caller,
    planId: string,
    source: JobTriggerSource,
  ): Promise<JobTriggerPreview>;
  planStats(caller: Caller, planId: string): Promise<JobPlanStats>;
  planSweeps(caller: Caller, planId: string, page: Pagination): Promise<Page<JobSweep>>;
  controlPlanJobs(
    caller: Caller,
    planId: string,
    expectedVersionId: string,
    control: 'stop' | 'retry',
  ): Promise<JobPlanJobsResult>;
  disableTrigger(caller: Caller, planId: string, triggerId: string): Promise<void>;
  recordActions(caller: Caller, objectTypeId: string): Promise<{ items: JobRecordAction[] }>;
  prepareBulkStart(
    caller: Caller,
    planId: string,
    input: JobBulkPrepareInput,
  ): Promise<PreparedJobBatch>;
  startBulk(
    caller: Caller,
    planId: string,
    input: JobBulkStartInput,
    key: string,
  ): Promise<JobBulkStartReceipt>;
  stageBulkStartReview(
    caller: Caller,
    surface: BuildSurface,
    planId: string,
    input: JobBulkPrepareInput,
  ): Promise<JobBulkReviewLink>;
  getBulkStartReview(caller: Caller, planId: string, id: string): Promise<JobBulkReview>;
  declineBulkStartReview(caller: Caller, planId: string, id: string): Promise<void>;
  confirmBulkStartReview(
    caller: Caller,
    planId: string,
    id: string,
    approvalProof?: string,
  ): Promise<JobBulkStartReceipt>;
  preview(
    caller: Caller,
    planId: string,
    versionId: string,
    input: JobPreviewInput,
    surface?: BuildSurface,
  ): Promise<JobPreviewReport>;
  getPreview(
    caller: Caller,
    planId: string,
    versionId: string,
    id: string,
    surface?: BuildSurface,
  ): Promise<JobPreviewReport>;
  prepare(caller: Caller, planId: string, input: JobPrepareInput): Promise<PreparedJob>;
  startReceipt(caller: Caller, planId: string, requestId: string): Promise<JobStartReceipt | null>;
  start(
    caller: Caller,
    planId: string,
    input: JobStartInput,
    key: string,
  ): Promise<JobStartReceipt>;
  listJobs(caller: Caller, query: JobListQuery): Promise<Page<JobView>>;
  job(caller: Caller, jobId: string): Promise<JobDetail>;
  runs(caller: Caller, jobId: string, page: Pagination): Promise<Page<JobRunView>>;
  actions(caller: Caller, jobId: string, page: Pagination): Promise<Page<JobActionView>>;
  deliver(caller: Caller, jobId: string, text: string, key: string): Promise<{ receiptId: string }>;
  stop(caller: Caller, jobId: string): Promise<JobDetail>;
  acknowledgeMissedStart(caller: Caller, jobId: string): Promise<JobDetail>;
  retry(caller: Caller, jobId: string): Promise<JobDetail>;
  answer(
    caller: Caller,
    questionId: string,
    answer: z.infer<typeof jobAnswerSchema>,
  ): Promise<{ id: string }>;
  withdrawAnswer(caller: Caller, questionId: string, receiptId: string): Promise<void>;
  withdrawNote(caller: Caller, jobId: string, receiptId: string): Promise<void>;
  retryAction(
    caller: Caller,
    jobId: string,
    actionId: string,
    input: JobRetryActionInput,
    key: string,
  ): Promise<{ actionId: string }>;
}

export function reviewAnswerRoutes(app: Hono<AppEnv>, jobs: JobsApi) {
  app.post('/review/requests/:id/answer', requireScope('write'), async (c) => {
    const caller = c.get('caller');
    const id = idParam(c);
    const input = await readBody(c, jobAnswerSchema, maxDeliveryBody);
    const receipt = await jobs.answer(caller, id, input);
    return c.json({ id, status: 'answered' as const, answerId: receipt.id });
  });
  app.delete('/review/requests/:id/answers/:answerId', requireScope('write'), async (c) => {
    await jobs.withdrawAnswer(c.get('caller'), idParam(c), idParam(c, 'answerId'));
    return c.body(null, 204);
  });
}

const planInput = z.strictObject({ kind: jobPlanKind });
const empty = z.strictObject({});
const filters = z.object({
  planId: z.uuid().optional(),
  focusRecordId: z.uuid().optional(),
  state: jobState.optional(),
  failing: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
  planKind: jobPlanKind.optional(),
  ended: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
  planHidden: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
});
const maxPlanBody = JOB_RUNTIME_LIMITS.planBodyBytes;
const maxDeliveryBody = 32 * 1024;

function planKindFilter(kind: string | undefined) {
  if (kind === undefined) return {};
  const parsed = jobPlanKind.safeParse(kind);
  if (!parsed.success) throw zodError(parsed.error);
  return { kind: parsed.data };
}

function page(c: Context): Pagination {
  const cursor = c.req.query('cursor');
  if (cursor !== undefined && (cursor.length === 0 || cursor.length > 512))
    throw new AppError(400, 'invalid_cursor', 'the cursor is invalid');
  return { limit: limitParam(c, 50, 100), ...(cursor ? { cursor } : {}) };
}

function requestKey(c: Context) {
  const key = c.req.header('idempotency-key');
  if (!key || key.length > 200)
    throw new AppError(
      400,
      'invalid_idempotency_key',
      'send an Idempotency-Key of 1–200 characters',
    );
  return key;
}

/** Job routes only parse the request. The service enforces member and workspace authority. */
export function jobRoutes(app: Hono<AppEnv>, jobs: JobsApi) {
  app.get('/jobs/capabilities', requireScope('read'), async (c) =>
    c.json(await jobs.capabilities(c.get('caller'))),
  );
  app.get('/job-record-actions', requireScope('read'), async (c) => {
    const object = z.uuid().safeParse(c.req.query('objectTypeId'));
    if (!object.success) throw zodError(object.error);
    return c.json(await jobs.recordActions(c.get('caller'), object.data));
  });
  app.get('/job-plans', requireScope('read'), async (c) =>
    c.json(
      await jobs.listPlans(c.get('caller'), {
        ...page(c),
        ...planKindFilter(c.req.query('kind')),
      }),
    ),
  );
  app.post('/job-plans', requireScope('write'), async (c) => {
    const { kind } = await readBody(c, planInput, maxDeliveryBody);
    return c.json(await jobs.createPlan(c.get('caller'), kind), 201);
  });
  app.get('/job-plans/:planId', requireScope('read'), async (c) =>
    c.json(await jobs.plan(c.get('caller'), idParam(c, 'planId'))),
  );
  app.get('/job-plans/:planId/authoring', requireScope('read'), async (c) => {
    const draft = z.uuid().optional().safeParse(c.req.query('draftId'));
    if (!draft.success) throw zodError(draft.error);
    c.header('Cache-Control', 'no-store');
    return c.json(
      await jobs.authoringPlan(c.get('caller'), 'rest', idParam(c, 'planId'), draft.data),
    );
  });
  app.post('/job-drafts', requireScope('write'), async (c) => {
    const key = c.req.header('idempotency-key') === undefined ? undefined : requestKey(c);
    const input = await readBody(c, jobAuthoringInput, maxPlanBody);
    c.header('Cache-Control', 'no-store');
    return c.json(await jobs.prepareDraft(c.get('caller'), input, key), 202);
  });
  app.get('/job-drafts/:draftId', requireScope('read'), async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(await jobs.draftStatus(c.get('caller'), 'rest', idParam(c, 'draftId')));
  });
  app.get('/job-drafts/:draftId/review', requireScope('read'), async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(await jobs.reviewDraft(c.get('caller'), idParam(c, 'draftId')));
  });
  app.post('/job-drafts/:draftId/approve', requireScope('write'), async (c) => {
    await readBody(c, empty, maxDeliveryBody);
    return c.json(await jobs.approveDraft(c.get('caller'), idParam(c, 'draftId')));
  });
  app.post('/job-drafts/:draftId/publish', requireScope('write'), async (c) => {
    const input = await readBody(
      c,
      z.strictObject({
        allowAccess: z.string().optional(),
        pendingWork: z.enum(['drain', 'discard']).optional(),
      }),
      maxDeliveryBody,
    );
    return c.json(await jobs.publishDraft(c.get('caller'), idParam(c, 'draftId'), input));
  });
  app.post('/job-drafts/:draftId/decline', requireScope('write'), async (c) => {
    await readBody(c, empty, maxDeliveryBody);
    await jobs.declineDraft(c.get('caller'), idParam(c, 'draftId'));
    return c.body(null, 204);
  });
  app.post('/job-drafts/:draftId/access', requireScope('write'), async (c) => {
    const { action } = await readBody(
      c,
      z.strictObject({ action: z.enum(['request', 'decline']) }),
      maxDeliveryBody,
    );
    return c.json(await jobs.decideDraftAccess(c.get('caller'), idParam(c, 'draftId'), action));
  });
  app.post('/job-drafts/:draftId/triggers', requireScope('admin'), async (c) => {
    const { index } = await readBody(c, jobDraftTriggerInput, maxDeliveryBody);
    return c.json(
      await jobs.activateDraftTrigger(c.get('caller'), idParam(c, 'draftId'), index),
      201,
    );
  });
  app.post('/job-plans/:planId/versions', requireScope('write'), async (c) => {
    const input = await readBody(c, jobPlanVersionInput, maxPlanBody);
    return c.json(await jobs.createVersion(c.get('caller'), idParam(c, 'planId'), input), 202);
  });
  app.post('/job-plans/:planId/versions/:versionId/restore', requireScope('write'), async (c) => {
    const { baseVersionId } = await readBody(
      c,
      z.strictObject({ baseVersionId: z.uuid() }),
      maxDeliveryBody,
    );
    return c.json(
      await jobs.restoreVersion(
        c.get('caller'),
        idParam(c, 'planId'),
        idParam(c, 'versionId'),
        baseVersionId,
        requestKey(c),
      ),
      202,
    );
  });
  app.post('/job-plans/:planId/versions/:versionId/consent', requireScope('write'), async (c) => {
    const { bindingDigest } = await readBody(c, jobConsentInput, maxDeliveryBody);
    return c.json(
      await jobs.consent(
        c.get('caller'),
        idParam(c, 'planId'),
        idParam(c, 'versionId'),
        bindingDigest,
      ),
    );
  });
  app.delete('/job-plans/:planId/versions/:versionId/consent', requireScope('write'), async (c) => {
    await jobs.withdrawConsent(c.get('caller'), idParam(c, 'planId'), idParam(c, 'versionId'));
    return c.body(null, 204);
  });
  app.post('/job-plans/:planId/versions/:versionId/approve', requireScope('admin'), async (c) => {
    const { expectedActiveVersionId } = await readBody(c, jobApproveInput, maxDeliveryBody);
    return c.json(
      await jobs.approve(
        c.get('caller'),
        idParam(c, 'planId'),
        idParam(c, 'versionId'),
        expectedActiveVersionId,
      ),
    );
  });
  app.post('/job-plans/:planId/versions/:versionId/preview', requireScope('write'), async (c) => {
    c.header('Cache-Control', 'no-store');
    const planId = idParam(c, 'planId');
    const versionId = idParam(c, 'versionId');
    const input = await readBody(c, jobPreviewInput, maxDeliveryBody);
    return c.json(await jobs.preview(c.get('caller'), planId, versionId, input), 202);
  });
  app.get(
    '/job-plans/:planId/versions/:versionId/preview/:previewId',
    requireScope('read'),
    async (c) => {
      c.header('Cache-Control', 'no-store');
      return c.json(
        await jobs.getPreview(
          c.get('caller'),
          idParam(c, 'planId'),
          idParam(c, 'versionId'),
          idParam(c, 'previewId'),
        ),
      );
    },
  );
  app.post('/job-plans/:planId/versions/:versionId/withdraw', requireScope('write'), async (c) => {
    await readBody(c, empty, maxDeliveryBody);
    return c.json(
      await jobs.withdrawVersion(c.get('caller'), idParam(c, 'planId'), idParam(c, 'versionId')),
    );
  });
  app.post('/job-plans/:planId/archive', requireScope('write'), async (c) => {
    await readBody(c, empty, maxDeliveryBody);
    return c.json(await jobs.archive(c.get('caller'), idParam(c, 'planId')));
  });
  for (const action of ['pause', 'resume'] as const) {
    app.post(`/job-plans/:planId/${action}`, requireScope('write'), async (c) => {
      const { expectedVersionId } = await readBody(c, jobPlanControlInput, maxDeliveryBody);
      return c.json(
        await jobs.pause(
          c.get('caller'),
          idParam(c, 'planId'),
          expectedVersionId,
          action === 'pause',
        ),
      );
    });
  }
  app.post('/job-plans/:planId/held', requireScope('write'), async (c) => {
    const input = await readBody(c, jobHeldInput, maxDeliveryBody);
    return c.json(await jobs.held(c.get('caller'), idParam(c, 'planId'), input));
  });
  app.post('/job-plans/:planId/run-now', requireScope('write'), async (c) => {
    const key = requestKey(c);
    const input = await readBody(c, jobRunNowInput, maxDeliveryBody);
    return c.json(await jobs.runNow(c.get('caller'), idParam(c, 'planId'), input, key), 202);
  });
  app.post('/job-plans/:planId/triggers', requireScope('write'), async (c) => {
    const input = await readBody(c, jobTriggerInput, maxDeliveryBody);
    return c.json(await jobs.addTrigger(c.get('caller'), idParam(c, 'planId'), input), 201);
  });
  app.post('/job-plans/:planId/triggers/preview', requireScope('read'), async (c) => {
    const { source } = await readBody(c, jobTriggerPreviewInput, maxDeliveryBody);
    return c.json(await jobs.previewTrigger(c.get('caller'), idParam(c, 'planId'), source));
  });
  app.get('/job-plans/:planId/stats', requireScope('read'), async (c) =>
    c.json(await jobs.planStats(c.get('caller'), idParam(c, 'planId'))),
  );
  app.get('/job-plans/:planId/sweeps', requireScope('read'), async (c) =>
    c.json(await jobs.planSweeps(c.get('caller'), idParam(c, 'planId'), page(c))),
  );
  for (const control of ['stop', 'retry'] as const) {
    app.post(`/job-plans/:planId/jobs/${control}`, requireScope('admin'), async (c) => {
      const { expectedVersionId } = await readBody(c, jobPlanControlInput, maxDeliveryBody);
      return c.json(
        await jobs.controlPlanJobs(
          c.get('caller'),
          idParam(c, 'planId'),
          expectedVersionId,
          control,
        ),
      );
    });
  }
  app.delete('/job-plans/:planId/triggers/:triggerId', requireScope('write'), async (c) => {
    await jobs.disableTrigger(c.get('caller'), idParam(c, 'planId'), idParam(c, 'triggerId'));
    return c.body(null, 204);
  });
  app.post('/job-plans/:planId/jobs/prepare', requireScope('write'), async (c) => {
    const input = await readBody(c, jobPrepareInput, maxDeliveryBody);
    c.header('Cache-Control', 'no-store');
    return c.json(await jobs.prepare(c.get('caller'), idParam(c, 'planId'), input));
  });
  app.post('/job-plans/:planId/jobs/bulk-prepare', requireScope('write'), async (c) => {
    const input = await readBody(c, jobBulkPrepareInput, maxDeliveryBody);
    c.header('Cache-Control', 'no-store');
    return c.json(await jobs.prepareBulkStart(c.get('caller'), idParam(c, 'planId'), input));
  });
  app.post('/job-plans/:planId/jobs/bulk-start', requireScope('write'), async (c) => {
    const key = requestKey(c);
    const input = await readBody(c, jobBulkStartInput, maxDeliveryBody);
    return c.json(await jobs.startBulk(c.get('caller'), idParam(c, 'planId'), input, key), 202);
  });
  app.post('/job-plans/:planId/jobs/bulk-reviews', requireScope('read'), async (c) => {
    const input = await readBody(c, jobBulkPrepareInput, maxDeliveryBody);
    c.header('Cache-Control', 'no-store');
    return c.json(
      await jobs.stageBulkStartReview(c.get('caller'), 'rest', idParam(c, 'planId'), input),
      201,
    );
  });
  app.get('/job-plans/:planId/jobs/bulk-reviews/:reviewId', requireScope('read'), async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(
      await jobs.getBulkStartReview(c.get('caller'), idParam(c, 'planId'), idParam(c, 'reviewId')),
    );
  });
  app.delete('/job-plans/:planId/jobs/bulk-reviews/:reviewId', requireScope('write'), async (c) => {
    await jobs.declineBulkStartReview(
      c.get('caller'),
      idParam(c, 'planId'),
      idParam(c, 'reviewId'),
    );
    return c.body(null, 204);
  });
  app.post(
    '/job-plans/:planId/jobs/bulk-reviews/:reviewId/start',
    requireScope('write'),
    async (c) => {
      const caller = c.get('caller');
      if (!caller.cli?.windowId)
        throw new AppError(
          403,
          'unattended_required',
          'This operation requires an unattended window.',
        );
      return c.json(
        await jobs.confirmBulkStartReview(caller, idParam(c, 'planId'), idParam(c, 'reviewId')),
        202,
      );
    },
  );
  app.post(
    '/job-plans/:planId/jobs/bulk-reviews/:reviewId/confirm',
    requireScope('write'),
    async (c) => {
      const { approvalProof } = await readBody(c, jobBulkReviewConfirmInput, maxDeliveryBody);
      return c.json(
        await jobs.confirmBulkStartReview(
          c.get('caller'),
          idParam(c, 'planId'),
          idParam(c, 'reviewId'),
          approvalProof,
        ),
        202,
      );
    },
  );
  app.post('/job-plans/:planId/jobs', requireScope('write'), async (c) => {
    const key = requestKey(c);
    const input = await readBody(c, jobStartInput, maxDeliveryBody);
    return c.json(await jobs.start(c.get('caller'), idParam(c, 'planId'), input, key), 202);
  });
  app.get('/job-plans/:planId/jobs/starts/:requestId', requireScope('write'), async (c) => {
    c.header('Cache-Control', 'no-store');
    const key = c.req.param('requestId');
    if (!key || key.length > 200)
      throw new AppError(400, 'invalid_idempotency_key', 'the Start request key is invalid');
    return c.json(await jobs.startReceipt(c.get('caller'), idParam(c, 'planId'), key));
  });
  app.get('/jobs', requireScope('read'), async (c) => {
    const parsed = filters.safeParse(c.req.query());
    if (!parsed.success) throw zodError(parsed.error);
    const { planId, focusRecordId, state, failing, planKind, ended, planHidden } = parsed.data;
    return c.json(
      await jobs.listJobs(c.get('caller'), {
        ...page(c),
        ...(planId ? { planId } : {}),
        ...(focusRecordId ? { focusRecordId } : {}),
        ...(state ? { state } : {}),
        ...(failing === undefined ? {} : { failing }),
        ...(planKind ? { planKind } : {}),
        ...(ended === undefined ? {} : { ended }),
        ...(planHidden ? { planHidden } : {}),
      }),
    );
  });
  app.get('/jobs/:jobId', requireScope('read'), async (c) =>
    c.json(await jobs.job(c.get('caller'), idParam(c, 'jobId'))),
  );
  app.get('/jobs/:jobId/runs', requireScope('read'), async (c) =>
    c.json(await jobs.runs(c.get('caller'), idParam(c, 'jobId'), page(c))),
  );
  app.get('/jobs/:jobId/actions', requireScope('read'), async (c) =>
    c.json(await jobs.actions(c.get('caller'), idParam(c, 'jobId'), page(c))),
  );
  app.post('/jobs/:jobId/deliveries', requireScope('write'), async (c) => {
    const key = requestKey(c);
    const { text } = await readBody(c, jobNoteInput, maxDeliveryBody);
    return c.json(await jobs.deliver(c.get('caller'), idParam(c, 'jobId'), text, key), 202);
  });
  app.delete('/jobs/:jobId/deliveries/:receiptId', requireScope('write'), async (c) => {
    await jobs.withdrawNote(c.get('caller'), idParam(c, 'jobId'), idParam(c, 'receiptId'));
    return c.body(null, 204);
  });
  app.post('/jobs/:jobId/stop', requireScope('write'), async (c) => {
    await readBody(c, empty, maxDeliveryBody);
    return c.json(await jobs.stop(c.get('caller'), idParam(c, 'jobId')));
  });
  app.post('/jobs/:jobId/acknowledge-missed-start', requireScope('write'), async (c) => {
    await readBody(c, empty, maxDeliveryBody);
    return c.json(await jobs.acknowledgeMissedStart(c.get('caller'), idParam(c, 'jobId')));
  });
  app.post('/jobs/:jobId/retry', requireScope('write'), async (c) => {
    await readBody(c, empty, maxDeliveryBody);
    return c.json(await jobs.retry(c.get('caller'), idParam(c, 'jobId')));
  });
  app.post('/jobs/:jobId/actions/:actionId/retry', requireScope('write'), async (c) => {
    const key = requestKey(c);
    const input = await readBody(c, jobRetryActionInput, maxDeliveryBody);
    return c.json(
      await jobs.retryAction(
        c.get('caller'),
        idParam(c, 'jobId'),
        idParam(c, 'actionId'),
        input,
        key,
      ),
      202,
    );
  });
}
