import { z } from 'zod';
import type { Actor } from './actor.js';
import { jobStartAt } from './job-start-time.js';
import {
  type JobCapabilities,
  type JobDetail,
  type JobPlanDetail,
  type JobPreviewReport,
  type JobTriggerPreview,
  jobBulkPrepareInput,
  jobEditRouting,
  jobPlanVersionInput,
  jobPreviewInput,
  jobTriggerDraft,
} from './jobs-api.js';
import { customerOutcome, voiceAgentDefinition } from './voice-agents.js';

export const automationFilter = z.enum(['all', 'attention', 'active', 'completed', 'setups']);
export type AutomationFilter = z.infer<typeof automationFilter>;

export const automationListInput = z.strictObject({
  filter: automationFilter.default('all'),
  q: z.string().trim().max(160).optional(),
  limit: z.number().int().min(1).max(100).default(30),
  cursor: z.string().min(1).max(512).optional(),
});

export const automationRef = z.strictObject({
  kind: z.enum(['job', 'plan', 'voice_agent', 'question']),
  id: z.uuid(),
});
export type AutomationRef = z.infer<typeof automationRef>;

const attention = z.enum([
  'question',
  'stuck',
  'external_action',
  'blocked_trigger',
  'failure_pause',
  'review',
  'voice_blocked',
  'voice_review',
  'missed_start',
  'follow_up',
]);
const callFollowUp = z.object({
  planId: z.uuid(),
  name: z.string().nullable(),
  goal: z.string().nullable(),
  line: z.string().nullable(),
  member: z.string().nullable(),
  accounts: z.array(z.string()),
  state: z.enum(['active', 'paused', 'blocked', 'disabled']),
  lastJobOutcome: z.string().nullable(),
  attention: z.array(attention),
});

const automationItem = z.object({
  ref: automationRef,
  name: z.string().nullable(),
  description: z.string().nullable(),
  recordLabel: z.string().nullable(),
  start: z.object({
    kind: z.enum([
      'once',
      'manual',
      'record_action',
      'schedule',
      'record_change',
      'record_event',
      'inbound_call',
      'incoming',
      'voice',
      'review',
    ]),
    label: z.string().optional(),
    operation: z.enum(['create', 'update']).optional(),
    at: z.iso.datetime({ offset: true }).optional(),
    timeZone: z.string().optional(),
    missed: z.literal(true).optional(),
  }),
  state: z.enum([
    'active',
    'archived',
    'awaiting_publication',
    'done',
    'draft',
    'expired',
    'needs_you',
    'queued',
    'paused',
    'ready',
    'running',
    'scheduled',
    'stopped',
    'stuck',
    'waiting',
  ]),
  attention: z.array(attention),
  exceptions: z.array(
    z.object({
      ref: automationRef,
      recordLabel: z.string().nullable(),
      attention: z.array(attention),
    }),
  ),
  followUps: z.array(callFollowUp).optional(),
  counts: z.object({ active: z.int().nonnegative(), attention: z.int().nonnegative() }).optional(),
  setupRequestId: z.uuid().optional(),
});
export type AutomationItem = z.infer<typeof automationItem>;

export const automationSetupSummary = z.strictObject({
  requestId: z.uuid(),
  revision: z.uuid(),
  title: z.string(),
  target: automationRef.nullable(),
  next: z.string(),
  statusPath: z.string(),
});
export type AutomationSetupSummary = z.infer<typeof automationSetupSummary>;

export const automationPage = z.object({
  items: z.array(automationItem),
  nextCursor: z.string().nullable(),
  unavailable: z.array(z.enum(['jobs', 'calling', 'chat'])),
  setups: z.array(automationSetupSummary).optional(),
});
export type AutomationPage = z.infer<typeof automationPage>;

export const automationJobSetup = z.strictObject({
  goal: z.string().trim().min(1).max(1500),
  start: z.string().trim().min(1).max(500),
  direction: z.enum(['inbound', 'outbound']),
});
const sharedPlan = z.strictObject({
  kind: z.literal('shared'),
  version: jobPlanVersionInput,
  triggers: z.array(jobTriggerDraft).max(10).optional(),
});
const oneOff = z.strictObject({
  kind: z.literal('one_off'),
  version: jobPlanVersionInput,
  focusRecordId: z.uuid().optional(),
  input: jobPreviewInput.shape.input,
  startAt: jobStartAt.optional(),
});
const voice = z.strictObject({
  kind: z.literal('voice_agent'),
  definition: voiceAgentDefinition,
});
export const automationCandidate = z.discriminatedUnion('kind', [sharedPlan, oneOff, voice]);
export const automationComponent = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['plan', 'voice_agent']) }),
  z.strictObject({ kind: z.literal('follow_up'), lineId: z.uuid(), triggerId: z.uuid() }),
]);
const requestKey = z.string().trim().min(1).max(200);
const targetRevision = z.string().regex(/^[a-f0-9]{64}$/);
const requestStamp = { requestId: z.uuid(), expectedRevision: z.uuid() };
export const automationPrepareInput = z.discriminatedUnion('intent', [
  z.strictObject({
    intent: z.literal('create'),
    candidate: z.discriminatedUnion('kind', [
      sharedPlan,
      oneOff,
      voice.extend({
        jobSetup: automationJobSetup.optional(),
      }),
    ]),
    idempotencyKey: requestKey,
  }),
  z.strictObject({
    intent: z.literal('continue'),
    ...requestStamp,
    step: z.enum(['voice_agent', 'job']),
    candidate: automationCandidate,
    lineId: z.uuid().optional(),
    replaceClosed: z.literal(true).optional(),
    idempotencyKey: requestKey,
  }),
  z.strictObject({
    intent: z.literal('edit'),
    target: automationRef,
    component: automationComponent,
    expectedRevision: targetRevision,
    candidate: z.discriminatedUnion('kind', [sharedPlan.omit({ triggers: true }), voice]),
    routing: jobEditRouting.optional(),
    idempotencyKey: requestKey,
  }),
  z.strictObject({
    intent: z.enum(['reuse', 'repeat']),
    target: automationRef,
    expectedRevision: targetRevision,
    candidate: z.discriminatedUnion('kind', [sharedPlan, oneOff]),
    idempotencyKey: requestKey,
  }),
  z.strictObject({
    intent: z.literal('start'),
    target: automationRef.extend({ kind: z.literal('plan') }),
    expectedRevision: targetRevision,
    candidate: jobBulkPrepareInput,
    idempotencyKey: requestKey,
  }),
  z.strictObject({
    intent: z.literal('cancel'),
    ...requestStamp,
    idempotencyKey: requestKey,
  }),
]);
export type AutomationPrepareInput = z.input<typeof automationPrepareInput>;

export const automationCallSample = z.strictObject({
  outcome: customerOutcome,
  identified: z.boolean(),
});
export type AutomationCallSample = z.infer<typeof automationCallSample>;
export const automationPreviewInput = z.strictObject({
  expectedRevision: z.uuid(),
  component: z.enum(['voice_agent', 'job', 'routing']),
  sample: jobPreviewInput.optional(),
  callSample: automationCallSample.optional(),
  triggerIndex: z.int().min(0).max(9).optional(),
  idempotencyKey: requestKey,
});
export type AutomationPreviewInput = z.infer<typeof automationPreviewInput>;
export const automationStatusInput = z.strictObject({ requestId: z.uuid() });
export const automationDetailInput = z.strictObject({
  target: automationRef,
  cursor: automationListInput.shape.cursor,
  limit: automationListInput.shape.limit,
});
export type AutomationDetailInput = z.input<typeof automationDetailInput>;
export const AUTOMATION_TOOLS = [
  'list_automations',
  'get_automation',
  'prepare_automation',
  'get_automation_status',
  'preview_automation',
  'get_automation_capabilities',
] as const;

const decision = z.strictObject({
  kind: z.enum(['propose_voice', 'publish_voice', 'consent', 'approve', 'enable', 'start']),
  role: z.enum(['owner', 'member', 'admin']),
  path: z.string(),
  url: z.url().optional(),
});
const componentState = z.enum([
  'unavailable',
  'waiting_for_review',
  'waiting_for_publication',
  'waiting_for_line',
  'ready_to_prepare',
  'checking',
  'invalid',
  'needs_consent',
  'needs_approval',
  'needs_activation',
  'needs_start',
  'approved',
  'enabled',
  'active',
  'paused',
  'blocked',
  'removed',
  'finished',
  'scheduled',
  'expired',
  'withdrawn',
  'superseded',
  'cancelled',
]);
export const automationPreviewResult = z.strictObject({
  component: automationPreviewInput.shape.component,
  state: z.enum(['available', 'queued', 'skipped', 'unavailable']),
  explanation: z.string(),
  path: z.string().optional(),
  previewId: z.uuid().optional(),
  report: z.custom<JobPreviewReport>().optional(),
  match: z.custom<JobTriggerPreview>().optional(),
});
export type AutomationPreviewResult = z.infer<typeof automationPreviewResult>;
export const automationStatus = automationSetupSummary.extend({
  ownerId: z.uuid(),
  intent: z.string(),
  jobSetup: automationJobSetup.nullable(),
  complete: z.boolean(),
  steps: z.array(
    z.strictObject({
      kind: z.enum(['voice_agent', 'job']),
      state: componentState,
      ref: automationRef.optional(),
      revisionId: z.uuid().optional(),
      draftId: z.uuid().optional(),
      proposalId: z.uuid().optional(),
      triggers: z
        .array(z.strictObject({ id: z.uuid(), status: z.string(), blocker: z.string().nullable() }))
        .optional(),
      problems: z.array(z.string()).optional(),
    }),
  ),
  decisions: z.array(decision),
  receipts: z.array(
    z.strictObject({
      kind: decision.shape.kind,
      id: z.uuid(),
      actor: z.custom<Actor>().nullable(),
      at: z.string().nullable(),
    }),
  ),
  preview: automationPreviewResult.nullable(),
});
export type AutomationStatus = z.infer<typeof automationStatus>;

export type AutomationRoutingRule = {
  id: string;
  status: 'enabled' | 'blocked';
  mode: 'start' | 'wake';
  source: z.infer<typeof jobTriggerDraft>['source'];
  keyMode: 'record' | 'occurrence' | null;
  blockedCode: string | null;
  cutoff: string;
  afterPosition: string | null;
  voiceVersionId: string | null;
  lineAssigned: boolean | null;
};
const permissions = z.strictObject({
  canPrepareEdit: z.boolean(),
  canApprove: z.boolean(),
  canReuse: z.boolean(),
  reason: z.string().optional(),
});
const planDetail = z.strictObject({
  plan: z.custom<JobPlanDetail>(),
  definition: jobPlanVersionInput.optional(),
  routing: z.custom<AutomationRoutingRule[]>(),
  work: z.strictObject({
    live: z.number(),
    captured: z.number(),
    sweeps: z.number(),
    lateCalls: z.number(),
    unread: z.boolean(),
  }),
});
export const automationDetail = z.strictObject({
  ref: automationRef,
  title: z.string(),
  revision: targetRevision,
  actions: permissions,
  plan: planDetail.optional(),
  job: z.custom<JobDetail>().optional(),
  question: z
    .strictObject({ id: z.uuid(), question: z.string(), options: z.array(z.string()) })
    .optional(),
  voice: z
    .strictObject({
      versionId: z.uuid().nullable(),
      status: z.string(),
      definition: voiceAgentDefinition.optional(),
      lines: z.array(
        z.strictObject({
          id: z.uuid(),
          numberId: z.uuid().nullable(),
          number: z.string().nullable(),
          provider: z.string().nullable(),
          slug: z.string().nullable(),
        }),
      ),
      followUps: z.array(
        z.strictObject({
          planId: z.uuid(),
          lineId: z.uuid(),
          triggerId: z.uuid(),
          status: z.string(),
          revision: targetRevision,
        }),
      ),
      usedBy: automationPage,
    })
    .optional(),
  setupRequestId: z.uuid().optional(),
});
export type AutomationDetail = z.infer<typeof automationDetail>;

export type AutomationCapabilities = {
  authoring: { available: boolean; write: boolean; reason?: string };
  jobs: JobCapabilities | null;
  voice: {
    defaults: { event: string; phoneMatchField: string } | null;
    objects: {
      id: string;
      name: string;
      class: string;
      fields: { id: string; name: string; type: string }[];
    }[];
    tools: object[];
    accountOwner: string | null;
    phone: boolean;
    web: boolean;
    text: boolean;
  } | null;
};
