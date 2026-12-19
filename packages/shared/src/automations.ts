import { z } from 'zod';
import type { Actor } from './actor.js';
import {
  allowedSchema,
  type JobCapabilities,
  type JobDetail,
  type JobPlanDetail,
  type JobPreviewReport,
  type JobTriggerPreview,
  type JobTriggerSource,
  jobAuthoringInput,
  jobBulkPrepareInput,
  jobEditRouting,
  jobPlanVersionInput,
  jobPreviewInput,
  type jobTriggerDraft,
} from './jobs-api.js';
import { customerOutcome, voiceAgentDefinition } from './voice-agents.js';

export const automationFilter = z.enum(['all', 'attention', 'active', 'completed', 'setups']);
export type AutomationFilter = z.infer<typeof automationFilter>;

export const automationWorkspaceView = z.enum([
  'active',
  'attention',
  'completed',
  'paused',
  'archived',
  'off',
]);
export type AutomationWorkspaceView = z.infer<typeof automationWorkspaceView>;

export const automationListInput = z.strictObject({
  filter: automationFilter.default('all'),
  view: automationWorkspaceView.optional(),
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
  'assignment',
  'unavailable',
]);
const automationActivity = z.object({
  running: z.int().nonnegative(),
  waiting: z.int().nonnegative(),
});
const jobReview = z.object({
  kind: z.literal('job'),
  draftId: z.uuid(),
  requestId: z.uuid().optional(),
  action: z.literal('access').optional(),
});
const voiceReview = z.object({
  kind: z.literal('voice'),
  id: z.uuid(),
  proposalId: z.uuid(),
  requestId: z.uuid().optional(),
});
const automationReview = z.discriminatedUnion('kind', [jobReview, voiceReview]);
export type AutomationReview = z.infer<typeof automationReview>;

export const automationAccessRequest = z.strictObject({
  kind: z.enum(['job', 'voice']),
  candidateId: z.uuid(),
  title: z.string(),
  path: z.string(),
});
export type AutomationAccessRequest = z.infer<typeof automationAccessRequest>;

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
  activity: automationActivity.optional(),
  lastRunAt: z.iso.datetime({ offset: true }).optional(),
  review: jobReview.optional(),
});

const recentChange = z.strictObject({
  requestId: z.uuid(),
  note: z.string().nullable(),
  actor: z.custom<Actor>(),
  at: z.string(),
  canUndo: z.boolean(),
});

export const automationSetupSummary = z.strictObject({
  requestId: z.uuid(),
  revision: z.uuid(),
  title: z.string(),
  target: automationRef.nullable(),
  next: z.string(),
  statusPath: z.string(),
  chatId: z.uuid().optional(),
});
export type AutomationSetupSummary = z.infer<typeof automationSetupSummary>;

const workspaceSetup = automationSetupSummary.extend({
  step: z.enum([
    'voice',
    'publish',
    'joint',
    'continue',
    'checking',
    'fix',
    'activate',
    'job',
    'start',
    'change',
  ]),
  createdAt: z.iso.datetime({ offset: true }),
});
export type AutomationWorkspaceSetup = z.infer<typeof workspaceSetup>;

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
    'blocked',
    'done',
    'draft',
    'expired',
    'needs_you',
    'off',
    'queued',
    'paused',
    'ready',
    'running',
    'scheduled',
    'stopped',
    'stuck',
    'unassigned',
    'waiting',
  ]),
  attention: z.array(attention),
  attentionCounts: z.partialRecord(attention, z.int().nonnegative()),
  activeVersionId: z.uuid().nullable(),
  actions: z.object({ retry: allowedSchema, stop: allowedSchema }),
  exceptions: z.array(
    z.object({
      ref: automationRef,
      recordLabel: z.string().nullable(),
      jobId: z.uuid().optional(),
      actions: z.object({ retry: allowedSchema }).optional(),
      attention: z.array(attention),
    }),
  ),
  followUps: z.array(callFollowUp).optional(),
  counts: z.object({ active: z.int().nonnegative(), attention: z.int().nonnegative() }).optional(),
  setupRequestId: z.uuid().optional(),
  recentChange: recentChange.optional(),
  review: automationReview.optional(),
  reviews: z.array(automationReview).optional(),
  setupRequests: z.array(workspaceSetup).optional(),
  activity: automationActivity.optional(),
  /**
   * How the automation runs, from its effective definition and authority:
   * `phone` when it answers or places calls through a Voice, `agent` for a
   * `retainer.agent` turn and `model` for a `retainer.model` call. A model a
   * Voice or an agent turn uses internally doesn't set `model`.
   */
  uses: z.object({ phone: z.boolean(), agent: z.boolean(), model: z.boolean() }),
  createdAt: z.iso.datetime({ offset: true }).optional(),
  lastRunAt: z.iso.datetime({ offset: true }).optional(),
  lastConversationAt: z.iso.datetime({ offset: true }).optional(),
});
export type AutomationItem = z.infer<typeof automationItem>;

export const automationPage = z.object({
  items: z.array(automationItem),
  nextCursor: z.string().nullable(),
  unavailable: z.array(z.enum(['jobs', 'calling', 'chat'])),
  setups: z.array(automationSetupSummary).optional(),
  workspaceSetups: z.array(workspaceSetup).optional(),
  attentionCount: z.int().nonnegative().optional(),
});
export type AutomationPage = z.infer<typeof automationPage>;

export const automationJobSetup = z.strictObject({
  goal: z.string().trim().min(1).max(1500),
  start: z.string().trim().min(1).max(500),
  direction: z.enum(['inbound', 'outbound']),
  combined: z.literal(true).optional(),
});
// A setup keeps its own revision and target, so its candidates carry only the definition.
const [oneOffDraft, sharedDraft] = jobAuthoringInput.options;
const sharedPlan = sharedDraft.pick({ kind: true, version: true, triggers: true });
const oneOff = oneOffDraft.omit({ revisesDraftId: true });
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
const changeNote = z.string().trim().min(1).max(1000).optional();
const targetRevision = z.string().regex(/^[a-f0-9]{64}$/);
const requestStamp = { requestId: z.uuid(), expectedRevision: z.uuid() };
export const automationPrepareInput = z.discriminatedUnion('intent', [
  z.strictObject({
    intent: z.literal('create'),
    candidate: z.discriminatedUnion('kind', [
      sharedPlan,
      oneOff,
      voice.extend({
        jobSetup: automationJobSetup.omit({ combined: true }).optional(),
        followUp: sharedPlan.omit({ triggers: true }).optional(),
      }),
    ]),
    idempotencyKey: requestKey,
    note: changeNote,
  }),
  z.strictObject({
    intent: z.literal('continue'),
    ...requestStamp,
    step: z.enum(['voice_agent', 'job']),
    candidate: automationCandidate,
    lineId: z.uuid().optional(),
    replaceClosed: z.literal(true).optional(),
    idempotencyKey: requestKey,
    note: changeNote,
  }),
  z.strictObject({
    intent: z.literal('edit'),
    target: automationRef,
    component: automationComponent,
    expectedRevision: targetRevision,
    candidate: z.discriminatedUnion('kind', [sharedPlan.omit({ triggers: true }), voice]),
    routing: jobEditRouting.optional(),
    idempotencyKey: requestKey,
    note: changeNote,
  }),
  z.strictObject({
    intent: z.enum(['reuse', 'repeat']),
    target: automationRef,
    expectedRevision: targetRevision,
    candidate: z.discriminatedUnion('kind', [sharedPlan, oneOff]),
    idempotencyKey: requestKey,
    note: changeNote,
  }),
  z.strictObject({
    intent: z.literal('start'),
    target: automationRef.extend({ kind: z.literal('plan') }),
    expectedRevision: targetRevision,
    candidate: jobBulkPrepareInput,
    idempotencyKey: requestKey,
    note: changeNote,
  }),
  z.strictObject({
    intent: z.literal('restore'),
    target: automationRef.extend({ kind: z.literal('plan') }),
    expectedRevision: targetRevision,
    versionId: z.uuid(),
    idempotencyKey: requestKey,
    note: changeNote,
  }),
  z.strictObject({
    intent: z.literal('cancel'),
    ...requestStamp,
    idempotencyKey: requestKey,
    note: changeNote,
  }),
]);
export type AutomationPrepareInput = z.input<typeof automationPrepareInput>;

/** One decision on a staged phone agent and its after-call plan. */
export const automationSetupDecision = z.strictObject({
  expectedRevision: z.uuid(),
  decision: z.enum(['approve', 'decline']),
  voiceAccess: z.string().nullable(),
  voiceImpact: z.string().nullable(),
  jobAccess: z.string().nullable(),
  idempotencyKey: requestKey,
});
export type AutomationSetupDecision = z.infer<typeof automationSetupDecision>;

export const automationControlAction = z.enum([
  'pause',
  'resume',
  'stop',
  'disable',
  'remove_follow_up',
  'archive',
  'restore_archive',
  'delete',
]);
export type AutomationControlAction = z.infer<typeof automationControlAction>;
export const automationControlComponent = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['job', 'plan', 'voice_agent']) }),
  z.strictObject({ kind: z.literal('follow_up'), lineId: z.uuid(), triggerId: z.uuid() }),
  z.strictObject({ kind: z.literal('rule'), triggerId: z.uuid() }),
]);
export const automationChangeInput = z.strictObject({
  target: automationRef,
  component: automationControlComponent,
  expectedRevision: targetRevision,
  action: automationControlAction,
  note: changeNote,
  idempotencyKey: requestKey,
});
export type AutomationChangeInput = z.infer<typeof automationChangeInput>;
const liveDisposition = z.enum(['finish', 'stop']);
const heldDisposition = z.enum(['run', 'discard']);
export const automationChangeDecision = z.discriminatedUnion('decision', [
  z.strictObject({
    decision: z.literal('approve'),
    expectedRevision: z.uuid(),
    impact: targetRevision,
    live: liveDisposition.optional(),
    held: heldDisposition.optional(),
    resumeLive: z.literal(true).optional(),
    irreversible: z.literal(true).optional(),
    /** The start rules to turn back on, from the impact's `rules`. */
    rules: z.array(z.uuid()).max(50).optional(),
    idempotencyKey: requestKey,
  }),
  z.strictObject({
    decision: z.literal('decline'),
    expectedRevision: z.uuid(),
    impact: targetRevision,
    idempotencyKey: requestKey,
  }),
]);
export type AutomationChangeDecision = z.infer<typeof automationChangeDecision>;
export const automationChangeImpact = z.strictObject({
  state: z.string(),
  line: z.string().optional(),
  live: z.int().nonnegative(),
  scheduled: z.int().nonnegative(),
  held: z.int().nonnegative(),
  admitted: z.int().nonnegative(),
  lateCalls: z.int().nonnegative(),
  unread: z.boolean(),
  lines: z.int().nonnegative(),
  channels: z.array(z.enum(['phone', 'web', 'text', 'outbound'])),
  keepsAnswering: z.boolean(),
  liveChoice: z.boolean(),
  heldChoice: z.boolean(),
  finishResumesLive: z.boolean(),
  /** A restore that cannot tell which start rules were on offers these, newest first. */
  rules: z
    .array(
      z.strictObject({
        id: z.uuid(),
        mode: z.enum(['start', 'wake']),
        source: z.custom<JobTriggerSource>(),
        keyMode: z.enum(['occurrence', 'record']).nullable(),
      }),
    )
    .optional(),
  inventory: z.record(z.string(), z.int().nonnegative()).optional(),
  blockers: z.array(z.strictObject({ code: z.string(), message: z.string() })),
});
export type AutomationChangeImpact = z.infer<typeof automationChangeImpact>;
export const automationChangeReceipt = z.strictObject({
  id: z.uuid(),
  actor: z.custom<Actor>(),
  at: z.string(),
  decision: z.enum(['approve', 'decline']),
  live: liveDisposition.optional(),
  held: heldDisposition.optional(),
  resumeLive: z.literal(true).optional(),
  irreversible: z.literal(true).optional(),
  rules: z.array(z.uuid()).optional(),
  impact: automationChangeImpact,
  stopped: z.int().nonnegative(),
  state: z.string(),
});
export type AutomationChangeReceipt = z.infer<typeof automationChangeReceipt>;
export const automationChangeReview = z.strictObject({
  action: automationControlAction,
  component: automationControlComponent,
  planId: z.uuid().optional(),
  role: z.enum(['owner', 'editor', 'admin']),
  impact: automationChangeImpact,
  digest: targetRevision,
  state: z.enum(['pending', 'stale', 'blocked', 'cancelled', 'declined', 'applied']),
  cleanup: z
    .strictObject({ stopped: z.int().nonnegative(), remaining: z.int().nonnegative() })
    .optional(),
  receipt: automationChangeReceipt.optional(),
});
export type AutomationChangeReview = z.infer<typeof automationChangeReview>;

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
export const automationUndoResult = z.strictObject({
  applied: z.literal(true),
  summary: z.string(),
});
export type AutomationUndoResult = z.infer<typeof automationUndoResult>;
export const automationStatusInput = z.strictObject({ requestId: z.uuid() });
export const automationDetailInput = z.strictObject({
  target: automationRef,
  cursor: automationListInput.shape.cursor,
  historyCursor: automationListInput.shape.cursor,
  limit: automationListInput.shape.limit,
});
export type AutomationDetailInput = z.input<typeof automationDetailInput>;
export const AUTOMATION_TOOLS = [
  'list_automations',
  'get_automation',
  'prepare_automation',
  'request_automation_change',
  'get_automation_status',
  'preview_automation',
  'get_automation_capabilities',
  'undo_automation_change',
] as const;

const decision = z.strictObject({
  kind: z.enum([
    'propose_voice',
    'publish_voice',
    'consent',
    'approve',
    'enable',
    'start',
    'change',
  ]),
  role: z.enum(['owner', 'member', 'editor', 'admin']),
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
  previewIds: z.array(z.uuid()).optional(),
  reports: z.array(z.custom<JobPreviewReport>()).optional(),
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
  change: automationChangeReview.optional(),
  applied: z.literal(true).optional(),
  undone: z.literal(true).optional(),
  undo: z.strictObject({ requestId: z.uuid() }).optional(),
  needsDecision: z
    .strictObject({ path: z.string(), url: z.url().optional(), summary: z.string() })
    .optional(),
  waitingFor: z.strictObject({ userId: z.uuid(), name: z.string() }).optional(),
  summary: z.string().optional(),
  note: z.string().optional(),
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
const controlOption = automationChangeInput.pick({
  action: true,
  component: true,
  expectedRevision: true,
});
export type AutomationControlOption = z.infer<typeof controlOption>;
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
  controls: z.array(controlOption).optional(),
  history: z
    .strictObject({
      items: z.array(
        z.strictObject({
          id: z.uuid(),
          action: automationControlAction,
          component: automationControlComponent,
          receipt: automationChangeReceipt,
          note: z.string().nullable().optional(),
          canReadRequest: z.boolean().optional(),
        }),
      ),
      nextCursor: z.string().nullable(),
    })
    .optional(),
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
  recentChange: recentChange.optional(),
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
    whatsappTemplates: import('./whatsapp-templates.js').WhatsAppTemplate[];
    accountOwner: string | null;
    phone: boolean;
    web: boolean;
    text: boolean;
  } | null;
};
