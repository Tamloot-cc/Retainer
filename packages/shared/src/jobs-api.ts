import { z } from 'zod';
import type { Actor } from './actor.js';

const jsonObject = z.record(z.string(), z.json());
type JobJson = z.infer<typeof jsonObject>;

export const jobPlanKind = z.enum(['one_off', 'shared']);
export const jobState = z.enum([
  'running',
  'waiting',
  'needs_you',
  'stuck',
  'done',
  'stopped',
  'expired',
]);
export const jobLimits = z.strictObject({
  maxRuns: z.int().positive(),
  maxDays: z.int().positive(),
  maxSends: z.int().nonnegative(),
  runSeconds: z.int().positive().max(600).optional(),
});

export const jobPlanVersionInput = z.strictObject({
  goal: z.string().trim().min(1).max(4000),
  completionCriteria: z.string().trim().min(1).max(4000),
  source: z
    .string()
    .min(1)
    .max(64 * 1024),
  inputSchema: jsonObject,
  grantCeiling: jsonObject,
  limits: jobLimits,
  intentSteps: z.record(
    z.string().min(1).max(100),
    z.strictObject({ scope: z.enum(['batch', 'job']), operation: z.string().min(1).max(200) }),
  ),
});

export const jobTriggerSource = z.union([
  z.strictObject({
    kind: z.literal('record_change'),
    objectId: z.uuid(),
    operation: z.literal('create'),
  }),
  z.strictObject({
    kind: z.literal('record_change'),
    objectId: z.uuid(),
    operation: z.literal('update'),
    transition: z
      .strictObject({
        fieldKey: z.string().min(1),
        enteredValue: z.union([z.string(), z.number(), z.boolean(), z.null()]),
      })
      .optional(),
  }),
  z.strictObject({ kind: z.literal('record_event'), objectId: z.uuid() }),
  z.strictObject({ kind: z.literal('schedule'), cron: z.string().trim().min(1).max(100) }),
]);

export const jobTriggerInput = z.strictObject({
  expectedVersionId: z.uuid(),
  mode: z.enum(['start', 'wake']),
  source: jobTriggerSource,
  keyMode: z.enum(['occurrence', 'record']).optional(),
});

export const jobPrepareInput = z.strictObject({
  expectedVersionId: z.uuid(),
  focusRecordId: z.uuid().nullable().optional(),
  input: jsonObject,
});

export const jobStartInput = jobPrepareInput.extend({
  approvalProof: z.string().min(1).max(8192).optional(),
});

export const jobApproveInput = z.strictObject({ expectedActiveVersionId: z.uuid().nullable() });
export const jobConsentInput = z.strictObject({
  bindingDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
export const jobNoteInput = z.strictObject({ text: z.string().trim().min(1).max(4000) });
export const jobRetryActionInput = z.strictObject({
  expectedRequestHash: z.string().regex(/^[a-f0-9]{64}$/),
  acknowledgeUnknown: z.literal(true),
});

/** A draft tool may emit review references. Start itself takes the person's credential. */
export const jobDraftCard = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('job_start'),
    planId: z.uuid(),
    requestId: z.uuid(),
    start: jobPrepareInput,
  }),
  z.strictObject({
    kind: z.literal('job_plan'),
    planId: z.uuid(),
    versionId: z.uuid(),
    goal: z.string(),
  }),
]);

export type JobPlanKind = z.infer<typeof jobPlanKind>;
export type JobState = z.infer<typeof jobState>;
export type JobLimits = z.infer<typeof jobLimits>;
export type JobPlanVersionInput = z.infer<typeof jobPlanVersionInput>;
export type JobTriggerInput = z.infer<typeof jobTriggerInput>;
export type JobPrepareInput = z.infer<typeof jobPrepareInput>;
export type JobStartInput = z.infer<typeof jobStartInput>;
export type JobRetryActionInput = z.infer<typeof jobRetryActionInput>;
export type JobDraftCard = z.infer<typeof jobDraftCard>;

export type JobPlan = {
  id: string;
  kind: JobPlanKind;
  status: 'draft' | 'active' | 'archived';
  activeVersionId: string | null;
  goal: string | null;
  createdAt: string;
};

export type JobPlanVersion = Omit<JobPlanVersionInput, 'source'> & {
  id: string;
  planId: string;
  number: number;
  validation: { status: 'pending' | 'valid' | 'invalid'; problems?: string[] };
  approvalDigest: string;
  consent?: { bindingDigest: string; member: string; granted: boolean; canGrant: boolean };
  approvedAt: string | null;
  withdrawnAt: string | null;
};

export type JobTrigger = Omit<JobTriggerInput, 'expectedVersionId'> & {
  id: string;
  status: 'enabled' | 'disabled' | 'blocked';
  sourceLabel?: string;
};

export type JobPlanDetail = JobPlan & { versions: JobPlanVersion[]; triggers: JobTrigger[] };

export type JobStartReceipt = { jobId: string; receiptId: string };

export type PreparedJob = {
  planId: string;
  versionId: string;
  approvalProof: string;
  goal: string;
  completionCriteria: string;
  instructions?: string;
  focus: { id: string; label: string | null } | null;
  member: { id: string; name: string };
  accounts: { label: string; provider: string }[];
  permissions: string[];
  limits: JobLimits;
  input: JobJson;
};

export type JobView = {
  id: string;
  planId: string;
  versionId: string;
  goal: string;
  focus: { id: string; label: string | null } | null;
  state: JobState;
  startedBy: Actor;
  startedAt: string;
  outcome: string | null;
};

export type JobDetail = JobView & {
  completionCriteria: string;
  stateReason: string | null;
  endedAt: string | null;
  expiresAt: string;
  timer: { at: string; reason: string } | null;
  question: JobQuestion | null;
  notes: JobJson;
  limits: JobLimits;
  runsStarted: number;
  sendCount: number;
  canControl: boolean;
};

export type JobRunView = {
  id: string;
  number: number;
  state: 'leased' | 'retry_due' | 'settled' | 'failed' | 'fenced';
  claimedAt: string;
  finishedAt: string | null;
  logLine: string | null;
  changed: boolean | null;
  failureCode: string | null;
};

export type JobActionView = {
  id: string;
  operation: string;
  status: 'pending' | 'done' | 'failed' | 'unknown';
  createdAt: string;
  finishedAt: string | null;
  errorCode: string | null;
  retryRequestHash: string | null;
};

export type JobQuestion = {
  id: string;
  job: { id: string; goal: string };
  record: { id: string; label: string | null } | null;
  question: string;
  options: string[];
  createdAt: string;
};
