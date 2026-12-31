import {
  type Actor,
  type AGENT_PHONE_CALL,
  type AgentWhatsAppTool,
  type ConversationSummary,
  type JOB_CALL_OPERATION,
  type JOB_PAGE_LINK_OPERATION,
  JOB_RUNTIME_LIMITS,
  type JOB_SDK_VERSION,
  type JOB_WHATSAPP_OPERATION,
  type JobDeliveryKind,
  type JobEffectRequest,
  type JobFence,
  type JobPlanRules,
  type JobRecordActionConfig,
  type JobStartAt,
  jobFenceSchema,
  jobTriggerSource,
  reviewAnswerOptionSchema,
} from '@retainer/shared';
import { z } from 'zod';
import type { Tx } from '../db/tx.js';

export const liveJobStates = ['running', 'waiting', 'needs_you'] as const;
export type JobState = (typeof liveJobStates)[number] | 'done' | 'stopped' | 'expired';
export type KeyMode = 'record' | 'occurrence';
export type PlanKind = 'shared' | 'one_off';
/** What the core runs. `agent` is an agent of the rebuild: its jobs are assignments and its version holds a definition. */
export type RuntimePlanKind = PlanKind | 'agent';
export type Json = z.infer<typeof jsonSchema>;
export const jsonSchema = z.json();
export const objectSchema = z.record(z.string(), jsonSchema);
export type JobInput = z.infer<typeof objectSchema>;
export const limitsSchema = z.strictObject({
  maxRuns: z.int().positive().max(2_147_483_647),
  maxDays: z.int().positive().max(36500),
  maxSends: z.int().nonnegative().max(2_147_483_647),
  runSeconds: z
    .int()
    .positive()
    .max(JOB_RUNTIME_LIMITS.maxRunSeconds)
    .default(JOB_RUNTIME_LIMITS.defaultRunSeconds),
});
export type JobLimits = z.infer<typeof limitsSchema>;
export const bindingSchema = z.strictObject({
  provider: z.string().min(1),
  installationId: z.uuid(),
  registrationId: z.uuid(),
  connectionId: z.uuid().nullable(),
  ownerId: z.uuid().nullable(),
  generation: z.int().positive().nullable(),
  /** Bindings no longer pin a release: jobs use the installed one (decided 2026-12-10). */
  releaseDigest: z.string().min(1).optional(),
});
export type JobAccountBinding = z.infer<typeof bindingSchema>;
export const toolSchema = z.strictObject({
  operation: z.string().min(1),
  functionId: z.uuid(),
  effectClass: z.enum(['read', 'write', 'send']),
  inputDigest: z.string().min(1),
  outputDigest: z.string().min(1),
  registrationId: z.uuid(),
  connection: z.enum(['member', 'workspace']),
  model: z.boolean().default(false),
});
const recordGrant = z.strictObject({ operation: z.string().min(1), objectTypeId: z.uuid() });
export const ceilingSchema = z.strictObject({
  fence: jobFenceSchema.optional(),
  records: z.array(recordGrant).max(100),
  model: z.boolean(),
  /** Calendar availability, as the acting member could read it. Absent in versions that never granted it. */
  calendar: z.literal(true).optional(),
  /** Phone people: the voice agent that speaks and the number it calls from. */
  calls: z
    .strictObject({ agentId: z.uuid(), numberId: z.uuid(), voiceVersionId: z.uuid().optional() })
    .optional(),
  messages: z
    .strictObject({ numberId: z.uuid(), templates: z.array(z.uuid()).min(1).max(50) })
    .optional(),
  /** Published pages it may make links to. */
  pages: z.array(z.uuid()).min(1).max(20).optional(),
  tools: z.array(toolSchema).max(20),
  /** Functions of an agent's own code that its model may call. */
  functions: z.array(z.string().min(1)).max(50).optional(),
  triggerMember: z
    .strictObject({ userId: z.uuid(), accounts: z.array(bindingSchema).max(20) })
    .optional(),
});
export type JobGrantCeiling = z.infer<typeof ceilingSchema>;
export type JobAuthority = {
  basis: 'member' | 'shared_plan';
  fence?: JobFence;
  principalUserId: string;
  questionRecipientUserId: string;
  trigger: boolean;
  scopes: ('read' | 'write')[];
  records: JobGrantCeiling['records'];
  model: boolean;
  /** Absent on jobs started before the grant existed: they have none. */
  calendar?: true;
  calls?: NonNullable<JobGrantCeiling['calls']>;
  messages?: NonNullable<JobGrantCeiling['messages']>;
  pages?: NonNullable<JobGrantCeiling['pages']>;
  tools: JobGrantCeiling['tools'];
  /** What `functionGrant` names: an agent's code, bound when a run is claimed. */
  functions?: string[];
  accounts: JobAccountBinding[];
  /** Registrations whose lost account fails its own calls and leaves the job running. */
  optionalAccounts?: string[];
};
export const stepSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
/** An agent's code names its steps, often after an item: `confirm:<visit id>`. */
export const agentStepSchema = z.string().min(1).max(200);
export const intentStepsSchema = z.record(
  stepSchema,
  z.strictObject({
    scope: z.enum(['batch', 'job']),
    operation: z.string().min(1),
  }),
);
export type IntentSteps = z.infer<typeof intentStepsSchema>;
/** What plan code names: a step it declared, and an item. */
export type JobPlanIntent = { scope: 'batch' | 'job'; step: string; item: string };
/**
 * What an agent does has no declared step. Its identity is the row: a call by
 * the ID the server gave it when the model's answer was saved, a step of a
 * function by that call's ID and the name the code gives the step. The text its
 * code adds to the prompt is asked for once in a run.
 */
export type JobAgentIntent =
  | { scope: 'call'; actionId: string; decisionId: string; position: number }
  | { scope: 'step'; parentId: string; step: string }
  | { scope: 'context' };
export type JobIntent = JobPlanIntent | JobAgentIntent;
export type JobLease = { workspaceId: string; jobId: string; runId: string; fence: string };
/**
 * What one capability of the job's agent allows, built by the server from the
 * agent's published version (shared-agent-capabilities §3). Only an agent turn
 * carries one: plan code cannot name a capability, so it gains nothing by it.
 */
export type JobCapability = {
  name: string;
  /** The agent version it was offered from. The live version must still hold it unchanged. */
  versionId: string;
  records: JobGrantCeiling['records'];
  tools: JobGrantCeiling['tools'];
  accounts: JobAccountBinding[];
  /** The owner's consent to use their account, as the agent's publication recorded it. */
  consent?: { proposalId: string; ownerId: string };
  messages?: NonNullable<JobGrantCeiling['messages']>;
  pages?: string[];
  calendar?: true;
  /** The only properties of the result anyone reads through this action. */
  outputs?: string[];
  /** The booking a WhatsApp confirmation is about, checked again as it goes out. */
  booking?: string;
  /** Members whose time was offered from records alone, so their calendar is not consulted. */
  recordsOnly?: string[];
};
export type JobOperation = JobOperationKind & { capability?: JobCapability };
type JobOperationKind =
  | { kind: 'record_read' | 'record_write'; operation: string; objectTypeId: string }
  | { kind: 'model' | 'agent_call'; operation: string }
  | { kind: 'calendar_read'; operation: 'calendar.get' }
  | { kind: 'whatsapp'; operation: typeof JOB_WHATSAPP_OPERATION | AgentWhatsAppTool }
  | { kind: 'call'; operation: typeof JOB_CALL_OPERATION | typeof AGENT_PHONE_CALL }
  | { kind: 'page_link'; operation: typeof JOB_PAGE_LINK_OPERATION; page: string }
  | { kind: 'tool'; operation: string }
  /** An agent's code: a tool its model calls, a routine, or the text it adds to the prompt. */
  | { kind: 'function'; operation: string; role?: 'routine' | 'context' }
  /** A tool of the agent runtime itself: a read, an assignment tool or an ending. */
  | { kind: 'agent_tool'; operation: string; effect: 'read' | 'write'; own?: true };
/** An effect to perform. Only the server adds a capability, for its agent's own turn. */
export type JobEffect = Omit<JobEffectRequest, 'intent'> & {
  intent: JobIntent;
  capability?: JobCapability;
};
export type JobAdmission = {
  actor: Actor;
  authority: JobAuthority;
  account: JobAccountBinding | null;
  scopes: readonly ('read' | 'write')[];
  /** The job is an agent's assignment. */
  agent?: true;
};
/** The connected account a job writes from: the member's connection, or the workspace's installation. */
export const jobThreadAccount = (
  binding: Pick<JobAccountBinding, 'connectionId' | 'installationId'>,
) => binding.connectionId ?? binding.installationId;
/** Whether two bindings are one account of one holder. A reconnect keeps it. */
export const sameJobAccount = (a: JobAccountBinding, b: JobAccountBinding) =>
  a.registrationId === b.registrationId &&
  a.installationId === b.installationId &&
  a.ownerId === b.ownerId;
/** What an unknown effect on an account holds. A new connection of its owner is the same account. */
export const jobAccountTarget = (a: JobAccountBinding) =>
  `account:${a.registrationId}:${a.installationId}:${a.ownerId ?? 'workspace'}`;
export type JobThreadIdentity = {
  provider: string;
  /** `jobThreadAccount` of the account that holds the thread. */
  accountId: string;
  providerThreadId: string;
};
export type RecordTransition = {
  recordId: string;
  objectTypeId: string;
  operation: 'create' | 'update';
  before: Readonly<Record<string, unknown>>;
  after: Readonly<Record<string, unknown>>;
  cause: readonly string[];
  causeDepth: number;
};
export const triggerSourceSchema = jobTriggerSource;
export type TriggerSource = z.infer<typeof triggerSourceSchema>;
/** A job's deliveries, and an assignment's events (agents-rebuild-step-1 §7). */
export type DeliveryKind = JobDeliveryKind | 'message' | 'wakeup' | 'watch' | 'peer' | 'resolved';
export type DeliveryReceipt = {
  id: string;
  planId: string;
  disposition: 'started' | 'delivered' | 'ignored' | 'active_job_conflict';
  jobId: string | null;
  actionId: string | null;
};
export type JobDeliverySource = {
  planId: string;
  sourceKind:
    | 'record_event'
    | 'gmail'
    | 'source_message'
    | 'timer'
    | 'expiry'
    | 'answer'
    | 'note'
    | 'action_retry'
    | 'customer_call'
    | 'whatsapp_failure'
    | 'whatsapp_message'
    | 'wakeup'
    | 'watch'
    | 'peer'
    | 'resolved';
  sourceScope: string;
  sourceId: string;
  kind: Exclude<DeliveryKind, 'start'>;
  payload: JobInput;
  jobIds: readonly string[];
  cause?: readonly string[];
  causeDepth?: number;
};
export type JobDelivery = {
  id: string;
  seq: string;
  kind: DeliveryKind;
  payload: JobInput;
  received_at: Date;
  cause: string[];
  cause_depth: number;
};
export type JobView = {
  /** The one answer the model still gets once its budget is spent. */
  handover: { runId: string; number: number } | null;
  id: string;
  workspace_id: string;
  plan_id: string;
  plan_kind: RuntimePlanKind;
  version_id: string;
  key_mode: KeyMode;
  focus_record_id: string | null;
  input: JobInput;
  state: JobState;
  authority: JobAuthority;
  started_by: Actor;
  started_at: Date;
  start_at: Date | null;
  start_zone: string | null;
  missed_start_acknowledged_at: Date | null;
  expires_at: Date;
  limits: JobLimits;
  runs_started: number;
  send_count: number;
  /** Failed runs in a row. A settled run clears it. */
  failure_streak: number;
  /** Since when a live job carries an error; `state_reason` says which. Null when it has none. */
  failing_since: Date | null;
  final_due_at: Date | null;
  final_run_id: string | null;
  notes: JobInput;
  /** The saved summary of an assignment's older messages. */
  conversation_summary: ConversationSummary | null;
  /** What an agent's voice is told when the assignment's person calls. */
  call_brief: string | null;
  timer_generation: string;
  timer_at: Date | null;
  timer_reason: string | null;
  next_run_at: Date | null;
  retry_after: Date | null;
  urgent_at: Date | null;
  ended_at: Date | null;
  outcome: string | null;
  state_reason: string | null;
  /** Set on a test (agents-rebuild-step-4 §5): one run, whose effects are held. */
  test: JobTest | null;
};
export type JobTest = {
  sample: JobInput;
  /** A made-up email the test was given, by the reference its tools take. */
  email?: { eventId: string; from: string; subject: string; text: string } | undefined;
  /** Whose conversation it is, as if the person had written or called. Nothing is claimed. */
  addresses?:
    | { channel: 'whatsapp' | 'phone'; numberId: string; number: string; person: string }[]
    | undefined;
  /** When the person of `addresses` wrote on WhatsApp, which opens the free text window. */
  wroteAt?: string | undefined;
  /** The trigger the sample goes through, by its name in the definition. */
  trigger?: string | undefined;
  /** How its run ended. Without one, `state_reason` says what went wrong. */
  ending?: JobInput | undefined;
};
export type FinalReason = 'time_limit' | 'run_limit';
export type JobRun = {
  id: string;
  job_id: string;
  kind: 'run' | 'call';
  number: number;
  version_id: string | null;
  /** A call's own bindings, and whom it reaches. Null for a run. */
  authority: JobAuthority | null;
  targets: string[] | null;
  state: 'leased' | 'retry_due' | 'settled' | 'failed' | 'fenced';
  attempt: number;
  fence: string;
  lease_until: Date | null;
  effects_until: Date | null;
  retry_until: Date;
  available_at: Date;
  claimed_at: Date;
  failure_code: string | null;
  final_reason: FinalReason | null;
  timer_at_claim: Date | null;
  timer_reason_at_claim: string | null;
  notes_at_claim: JobInput;
  focus_at_claim: string | null;
  cause: string[];
  cause_depth: number;
  report_hash: string | null;
  settlement_result: JobSettlement | null;
  model_answers: number;
  model_usd: string;
  seen_changes: Record<string, string>;
};
export type ClaimedJobRun = {
  lease: JobLease;
  job: JobView;
  run: JobRun;
  deliveries: JobDelivery[];
  version: JobVersion;
  actor: Actor;
  now: Date;
  timeZone: string;
};
const reason = z.string().min(1).max(4000);
const nextLook = z.union([
  z.strictObject({ at: z.iso.datetime({ offset: true }), reason }),
  z.strictObject({ delayMs: z.int().min(60000), reason }),
]);
export const endingSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('wait'), next: nextLook.optional() }),
  z.strictObject({
    kind: z.literal('ask'),
    question: reason,
    options: z.array(reviewAnswerOptionSchema).min(1).max(20).optional(),
    next: nextLook.optional(),
  }),
  z.strictObject({ kind: z.literal('finish'), outcome: reason }),
]);
export const reportSchema = z.strictObject({
  ending: endingSchema,
  endingProof: z.string().optional(),
  notes: objectSchema,
  log: z.string().max(4000),
  changed: z.boolean(),
});
export type JobReport = z.infer<typeof reportSchema>;
export type JobAnswer = { text: string } | { option: string };
export type JobSettlement = { jobId: string; runId: string; state: JobState; retrying: boolean };
/**
 * The record checks a plan's rules need (jobs-upgrade §10). The filter
 * compiler lives above this layer, so callers pass it in.
 */
export type JobRules = {
  /** Whether the stop rule no longer compiles. An agent then holds its work for repair. */
  invalidStop(
    tx: Tx,
    workspaceId: string,
    rules: JobPlanRules | null,
    focusRecordId: string | null,
  ): Promise<boolean>;
  /** Whether the focus matches the stop rule. A rule that no longer compiles matches. */
  stopMatches(
    tx: Tx,
    workspaceId: string,
    rules: JobPlanRules | null,
    focusRecordId: string | null,
  ): Promise<boolean>;
};
export type JobActionRequest = {
  /** Checks the stop rule before a send is admitted. */
  rules?: JobRules;
  intent: JobIntent;
  operation: JobOperation;
  input: Json;
  resolvedInput?: Json;
  /** Whom or what an agent's action reaches outside, such as `email:dana@example.com`. */
  targets?: string[];
  /** The agent tool the model called and the provider's ID for the call. Stored, never an identity. */
  call?: { tool: string; id?: string };
  /**
   * What code asked for, hashed. It is the request's identity in place of what the
   * server resolved, which may differ when the same step is asked again.
   */
  asked?: string;
  extensionJobId?: string;
  account?: JobAccountBinding;
  /** Checked once the plan's rules allow a new send: a code refuses it uncharged. */
  refuse?: () => Promise<SendRefusal | null>;
  /** The refused send already has a fixed resolved input: asking again must repeat the same request. */
  pinned?: (prior: JobAction) => boolean;
};
/**
 * Why a send was refused before anything was dispatched. It is not charged,
 * and the same intent may ask again later.
 */
export const SEND_REFUSALS = [
  'effect_unresolved',
  'invalid_stop_rule',
  'stop_rule',
  'send_gap',
  'channel_off',
  'calls_busy',
  'call_too_soon',
  'call_prompt_too_long',
  'call_no_number',
  'call_number_ambiguous',
  'call_agent_unavailable',
  'call_number_unavailable',
  'whatsapp_line_unavailable',
  'whatsapp_template_unavailable',
  'whatsapp_recipient_changed',
  'whatsapp_no_number',
  'whatsapp_number_ambiguous',
  'whatsapp_invalid_variables',
  'whatsapp_no_consent',
  'whatsapp_booking_changed',
] as const;
export type SendRefusal = (typeof SEND_REFUSALS)[number];
/** How an authority names a function, so a routine and a tool never stand for each other. */
export const functionGrant = ({ operation, role }: { operation: string; role?: string }) =>
  role ? `${role}:${operation}` : operation;
export type JobDispatch = {
  providerIdempotencyKey?: string;
  providerDraftId?: string;
  extensionJobId?: string;
};
export type JobActionOutcome = {
  status: 'done' | 'failed' | 'unknown';
  result?: Json;
  errorCode?: string;
  providerMessageId?: string;
  providerThreadId?: string;
  /** What a model step cost, added to the run with its result. */
  modelUsd?: number;
};
export type JobAction = {
  id: string;
  job_id: string;
  first_run_id: string;
  intent_key: string;
  kind: string;
  operation: string;
  request_hash: string;
  request: Json;
  resolved_input: Json | null;
  account_binding: JobAccountBinding | null;
  status: 'pending' | JobActionOutcome['status'];
  effect_class: 'read' | 'write' | 'send';
  dispatch_state: 'reserved' | 'submitted';
  /** A test's effect, kept as a proposal. */
  held: boolean;
  dispatch_nonce: string | null;
  dispatch_run_id: string | null;
  dispatch_at: Date | null;
  dispatch_fence: string | null;
  picked_up_at: Date | null;
  provider_idempotency_key: string | null;
  provider_draft_id: string | null;
  provider_message_id: string | null;
  provider_thread_id: string | null;
  extension_job_id: string | null;
  result: Json | null;
  error_code: string | null;
  retry_of: string | null;
  decision_id: string | null;
  position: number | null;
  parent_id: string | null;
  step: string | null;
  targets: string[];
  tool: string | null;
  tool_call_id: string | null;
  created_at: Date;
  dispatchGranted?: boolean;
};
export type PrepareJobStart = {
  expectedVersionId: string;
  focusRecordId?: string | null;
  input: JobInput;
  startAt?: JobStartAt;
};
export type StartJob = PrepareJobStart & { approvalProof?: string };
export type PreparedJobStart = {
  versionId: string;
  focusRecordId: string | null;
  principalUserId: string;
  name: string;
  description: string | null;
  goal: string;
  completionCriteria: string;
  source: string;
  principalName: string;
  focusLabel: string | null;
  permissions: string[];
  input: JobInput;
  startAt?: JobStartAt;
  accounts: JobAccountBinding[];
  grant: JobGrantCeiling;
  limits: JobLimits;
  approvalProof: string;
};
export type ActionRetry = { expectedRequestHash: string; acknowledgeUnknown: true };
export type JobCompiledArtifact = {
  sdkVersion: typeof JOB_SDK_VERSION;
  sourceDigest: string;
  sdkDigest: string;
  compiledDigest: string;
  javascript: string;
};
export type JobValidation =
  | { status: 'pending'; attempt?: number; nextCheckAt?: string }
  | { status: 'valid'; sourceDigest: string; sdkVersion: string; artifact: JobCompiledArtifact }
  | { status: 'invalid'; sourceDigest: string; sdkVersion: string; problems?: unknown };

export type JobVersion = {
  id: string;
  plan_id: string;
  number: number;
  name: string;
  description: string | null;
  goal: string;
  completion_criteria: string;
  source: string;
  source_digest: string;
  sdk_version: string;
  input_schema: JobInput;
  intent_steps: IntentSteps;
  grant_ceiling: JobGrantCeiling;
  limits: JobLimits;
  /** An agent's instructions and functions. Null for a plan, whose program is `source`. */
  definition: Json | null;
  record_action: JobRecordActionConfig | null;
  rules: JobPlanRules | null;
  validation: JobValidation;
  consented_by: string | null;
  consent_digest: string | null;
  consent_scope?: { use: string; limits: JobLimits; rules: string[]; zone?: string | null } | null;
  consent_source_id?: string | null;
  consent_requested_by?: Actor | null;
  consent_declined_at?: Date | null;
  consent_withdrawn_at: Date | null;
  /** The member who saved an agent's version, or last restored it. Its triggers act for them. */
  member_user_id?: string | null;
  approved_at: Date | null;
  approved_by?: Actor | null;
  withdrawn_at: Date | null;
  created_at: Date;
  created_by: Actor;
};
