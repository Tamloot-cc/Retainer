import type {
  BindingWriteStamp,
  ExtensionAuthorization,
  ExtensionAuthorizationCompletion,
  ExtensionAuthorizeInput,
  ExtensionBindingChoices,
  ExtensionBindingPlan,
  ExtensionConnection,
  ExtensionConnectionInput,
  ExtensionInstallation,
  ExtensionInstallInput,
  ExtensionManifest,
  ExtensionOAuthClient,
  ExtensionPreview,
  ExtensionRecordButton,
  ExtensionRecordButtonRun,
} from '@retainer/extension';
import type {
  CalendarCopy,
  CalendarEntryReference,
  CalendarQuery,
  CalendarResult,
  CalendarSource,
  CalendarSourceMode,
  CreateDashboard,
  DashboardSummary,
  EnrollmentDetail,
  EnrollmentInput,
  EnrollmentView,
  MemberCalendarSources,
  OrganizationRole,
  PreparedEnrollment,
  SavedDashboard,
  UpdateDashboard,
  WorkspaceRole,
} from '@retainer/shared';
import { isMaintenance, maintenanceFetch } from './maintenance.js';

export { isMaintenance, isMaintenanceRead, retryAfterMs, waitForRetry } from './maintenance.js';

import type {
  Actor,
  AddedLinks,
  AgentBriefing,
  AggregateInput,
  AggregateResult,
  AssertionView,
  AttachedEventPage,
  BulkDeleteImpact,
  CommentPage,
  ContextInput,
  ContextPack,
  CreateViewInput,
  DecisionResult,
  DeleteImpact,
  DeleteRecordResult,
  DeletionDecision,
  DeletionRequestDetail,
  EventAttachment,
  LogEventInput as EventInput,
  EventPage,
  EventQueryInput,
  ExtensionRunInspection,
  FactPlace,
  GmailComposeInput,
  GmailComposeResult,
  JobActionView,
  JobAuthoringInput,
  JobBulkPrepareInput,
  JobBulkReview,
  JobBulkReviewLink,
  JobBulkStartInput,
  JobBulkStartReceipt,
  JobCapabilities,
  JobDetail,
  JobDraftReference,
  JobDraftReview,
  JobDraftStatus,
  JobHeldInput,
  JobHeldResult,
  JobPlan,
  JobPlanAuthoring,
  JobPlanDetail,
  JobPlanJobsResult,
  JobPlanKind,
  JobPlanStats,
  JobPlanVersion,
  JobPlanVersionInput,
  JobPrepareInput,
  JobPreviewInput,
  JobPreviewReport,
  JobRecordAction,
  JobRetryActionInput,
  JobRunNowInput,
  JobRunView,
  JobStartInput,
  JobStartReceipt,
  JobState,
  JobSweep,
  JobTrigger,
  JobTriggerInput,
  JobTriggerPreview,
  JobTriggerSource,
  JobView,
  LinkedRecordPage,
  LogEventResult,
  MergeInput,
  MergeResult,
  MergeSuggestionDecision,
  MoveEventsInput,
  MoveEventsResult,
  Page,
  PreparedJob,
  PreparedJobBatch,
  PresentedComment,
  PresentedFact,
  PresentedRecord,
  ProfileAlias,
  ProfileContextPack,
  QueryInput,
  RecordPage,
  RetractEventResult,
  ReviewCollection,
  ReviewQueue,
  RoutineButton,
  RoutineCapabilities,
  RoutineCheckResult,
  RoutineDetail,
  RoutineDraft,
  RoutineFlowStep,
  RoutinePreview,
  RoutineProblem,
  RoutineReport,
  RoutineRunAgentTask,
  RoutineRunView,
  RoutineView,
  SavedView,
  SchemaChange,
  SchemaChangeResult,
  SchemaDescription,
  SchemaOperation,
  SearchInput,
  SearchResult,
  Session,
  TemplateView,
  TimelineItemKind,
  TimelinePage,
  UpdateViewInput,
  UpsertRecordsResponse,
  ViewCheckResult,
  WorkspaceBindingsInput,
  WorkspaceFeedInput,
  WorkspaceFeedPage,
  WriteResponse,
} from '@retainer/shared';
export type RetainerClientOptions = {
  /** The Retainer server origin, such as https://retainer.tamloot.cc. */
  baseUrl: string;
  /** Bearer credential: workspace/installation key or a REST installation OAuth access token. */
  apiKey?: string;
  /** A CLI access token issued after browser consent. */
  accessToken?: string;
  /** The browser approval ID for a CLI action that requires individual confirmation. */
  approval?: string;
  remote?: { reason?: string };
  /** Fetch credential mode. Defaults to same-origin, which works for Retainer session cookies. */
  credentials?: 'omit' | 'same-origin' | 'include';
  /**
   * The workspace ID for session-cookie or CLI requests. A person
   * can reach several workspaces with one session; an API key belongs to
   * one, so key requests ignore this.
   */
  workspace?: string;
  /** Override fetch, for example to route requests through a proxy. */
  fetch?: typeof fetch;
  /** Called on HTTP 401, except for requests to /auth/session. */
  onUnauthorized?: () => void;
};
export type HealthResponse = {
  status: 'ok' | 'error';
  version: string;
  database: 'ok' | 'unreachable';
};
export class RetainerApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'RetainerApiError';
  }
}
export class RetainerNetworkError extends Error {
  constructor(cause: unknown) {
    super('Couldn’t reach Retainer. Check your connection.', { cause });
    this.name = 'RetainerNetworkError';
  }
}
export type PageOptions = { limit?: number; cursor?: string; signal?: AbortSignal };
export type PatchInput = {
  values: Record<string, unknown>;
  expectedUpdatedAt?: string;
  source?: string;
};
export type UpsertInput = PatchInput & {
  id?: string;
  match?: Record<string, unknown>;
  ifMissing?: 'fail' | 'create';
};
export type UpsertRecordsItem = Omit<UpsertInput, 'values'> & {
  object: string;
  values?: UpsertInput['values'];
  bindings?: BindingWriteStamp;
  /** For creates without id or match. Reuse the same key when retrying this item. */
  idempotencyKey?: string;
};
export type { MoveEventsInput, MoveEventsResult };
export type LogEventInput = EventInput & { bindings?: BindingWriteStamp };
export type RecordActionInput =
  | { kind: 'delete'; recordId: string }
  | { kind: 'merge'; recordId: string; mergedId: string };
type ReviewedRecord = { id: string; label: string | null; updatedAt: string };
export type RecordActionPreview = {
  record: ReviewedRecord;
  previewUrl?: string;
  previewPath: string;
} & (
  | { kind: 'delete'; records: DeleteImpact['records']; fingerprint: string }
  | {
      kind: 'merge';
      merged: ReviewedRecord;
      impact: { relations: number; events: number; facts: number };
    }
);
export type ConfirmRecordActionInput =
  | { kind: 'delete'; recordId: string; expectedUpdatedAt: string; fingerprint: string }
  | {
      kind: 'merge';
      recordId: string;
      mergedId: string;
      keptUpdatedAt: string;
      mergedUpdatedAt: string;
    };

type Participant = { handle?: string; recordId?: string; role?: string };
const isFailedChange = (body: unknown) =>
  typeof body === 'object' && body !== null && (body as { status?: unknown }).status === 'failed';
/** Correlates a successful keep with a draft rendered in this chat. */
export type BuildContext = { chatId: string; draftKey: string };

export type FeatureBuildKind = 'dashboard' | 'view' | 'routine' | 'voice_agent';
export type CustomerDisclosure = {
  match: string[];
  hear: string[];
  change: string[];
  accounts: string[];
  /** Jobs can have this agent call people. */
  calls?: boolean;
};
export type VoiceAgentItem = {
  id: string;
  name: string;
  active_version_id: string | null;
  pause_reason: string | null;
};
export type VoiceAgentList = {
  agents: VoiceAgentItem[];
  availability: { voice: boolean; text: boolean };
};
export type CustomerWebLink = { id: string; slug: string; created_at: string };
export type VoiceAgentDetail = {
  agent: VoiceAgentItem;
  phoneNumbers: string[];
  /** The numbers among phoneNumbers that also take WhatsApp messages and calls. */
  whatsappNumbers: string[];
  webLinks: CustomerWebLink[];
  /** Whether this deployment can serve web links (a voice runtime and Turnstile). */
  webLinksAvailable: boolean;
  versions: Array<{ id: string; definition: import('@retainer/shared').VoiceAgentDefinition }>;
  proposals: Array<{
    id: string;
    base_version_id?: string | null;
    definition: import('@retainer/shared').VoiceAgentDefinition;
    check: {
      problems: FeatureBuildProblem[];
      warnings: FeatureBuildProblem[];
      disclosure: CustomerDisclosure;
    };
  }>;
};
export type CustomerTestAdmission = { id: string; admission: string; origin: string };
export type CustomerConversationItem = {
  id: string;
  agent_id: string | null;
  agent_name: string | null;
  channel: 'voice' | 'text';
  /** How the customer reached the agent: an assigned number, a web link, or neither. */
  line: 'number' | 'web' | null;
  /** `outbound`: a job placed the call. */
  direction: 'inbound' | 'outbound';
  /** The customer's number, whoever called. */
  caller_number: string | null;
  status: string;
  outcome: string | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  event_id: string | null;
  /** Action counts by outcome, for calls and message conversations. */
  actions?: Partial<Record<'done' | 'refused' | 'unknown' | 'pending' | 'pending_review', number>>;
  /** Message counts by status, for message conversations. */
  messages?: Partial<
    Record<
      | 'queued'
      | 'processing'
      | 'reply_ready'
      | 'sending'
      | 'sent'
      | 'failed'
      | 'uncertain'
      | 'expired',
      number
    >
  >;
};
export type CustomerConversationList = {
  conversations: CustomerConversationItem[];
  nextCursor: string | null;
};
export type CustomerPreviewReply = {
  conversationId: string;
  status: 'reply_ready' | 'failed' | 'uncertain';
  text?: string;
  actions: Array<{ name: string; result: import('@retainer/shared').CustomerActionResult }>;
};
export type FeatureBuildAction = 'pin' | 'save_view' | 'update' | 'save_as_new' | 'propose';
export type FeatureBuildReceipt = {
  draftId: string;
  action: FeatureBuildAction;
  savedId?: string;
  revision?: string;
  keptAt: string;
};
export type FeatureBuildProblem = {
  path?: string;
  statement?: string;
  part?: string;
  at?: string;
  message: string;
};
type FeatureBuildEdit = { id: string; expectedUpdatedAt: string };
type ViewBuildDefinition = Omit<CreateViewInput, 'visibility' | 'position'> & { object: string };
type ViewBuildChanges = Omit<UpdateViewInput, 'visibility' | 'position' | 'expectedUpdatedAt'>;
export type PrepareBuildInput = { revisesDraftId?: string } & (
  | {
      feature: 'dashboard';
      definition: Pick<CreateDashboard, 'name' | 'program'>;
      target?: FeatureBuildEdit;
    }
  | ({ feature: 'view' } & (
      | { definition: ViewBuildDefinition; target?: FeatureBuildEdit }
      | { definition: ViewBuildChanges; target: FeatureBuildEdit }
    ))
  | {
      feature: 'voice_agent';
      definition: import('@retainer/shared').VoiceAgentDefinition;
      target?: { id: string; expectedVersionId: string | null };
    }
  | {
      feature: 'routine';
      definition: {
        sourceId: string;
        previewId?: string | null;
        accountOwner?: string;
        name: string;
        description: string;
        summary: string;
        report: RoutineReport;
        flow?: RoutineFlowStep[];
      };
      target?: { id: string; expectedVersionId: string | null };
    }
);
export type PrepareBuildResult =
  | { ok: false; problems: FeatureBuildProblem[] }
  | {
      ok: true;
      draftId: string;
      feature: FeatureBuildKind;
      title: string;
      expiresAt: string;
      previewPath: string;
      previewUrl?: string;
      previewInstructions?: string;
      reviewAccess?: string;
      summary: {
        count?: number;
        queries?: unknown[];
        warnings?: FeatureBuildProblem[];
        dryRun?: 'not_attached' | 'unavailable' | 'pending' | 'failed' | 'complete';
      };
    };
export type BuildStatus =
  | { status: 'pending' | 'expired' }
  | { status: 'kept'; receipt: FeatureBuildReceipt };
export type PreparedRoutineRun = {
  actionId: string;
  expiresAt: string;
  routineId: string;
  versionId: string;
  versionNumber: number;
  name: string;
  summary: string;
  records: { id: string; label: string | null }[];
};
type RoutineActionLink = {
  previewPath: string;
  previewUrl?: string;
  reviewAccess?: string;
};
type RoutineActionEffects = {
  tools: (PreparedEnrollment['tools'][number] & { accountOwner?: { id: string; name: string } })[];
};
export type PreparedManualAction = PreparedRoutineRun &
  RoutineActionLink &
  RoutineActionEffects & { kind: 'run' };
export type PreparedEnrollmentAction = Omit<PreparedEnrollment, 'tools'> &
  RoutineActionLink &
  RoutineActionEffects & { kind: 'enrollment' };
export type RoutineActionReceipt = { runs: string[] } | { enrollments: string[] };
export type RoutineActionReview = (
  | Omit<PreparedManualAction, keyof RoutineActionLink>
  | Omit<PreparedEnrollmentAction, keyof RoutineActionLink>
) & {
  status: 'pending' | 'expired' | 'confirmed';
  receipt: RoutineActionReceipt | null;
  canConfirm: boolean;
  manualWorkMovedToJobs?: true;
  runtimeUnavailable?: true;
  reviewer: string;
};

export type FeatureBuildReview = {
  feature: FeatureBuildKind;
  draftId: string;
  title: string;
  expiresAt: string;
  status: 'pending' | 'kept' | 'expired';
  receipt?: FeatureBuildReceipt;
  target?: { name?: string; visibility?: 'workspace' | 'private'; stale: boolean } | null;
  actions?: FeatureBuildAction[];
  problems?: FeatureBuildProblem[];
  warnings?: FeatureBuildProblem[];
  program?: string;
  voiceAgent?: import('@retainer/shared').VoiceAgentDefinition;
  disclosure?: CustomerDisclosure;
  routine?: {
    sourceId: string;
    name: string;
    description: string;
    summary: string;
    report: RoutineReport;
    flow?: RoutineFlowStep[];
    previewId?: string | null;
    checked: RoutineDraft;
  };
  view?: {
    preview: SavedView;
    count?: number;
    groups?: Extract<ViewCheckResult, { ok: true }>['groups'];
  };
};

export type {
  GmailComposeInput,
  GmailComposeResult,
  GmailRecipient,
  JobAuthoringInput,
  JobDraftReference,
  JobDraftReview,
  JobDraftStatus,
  JobPlanAuthoring,
} from '@retainer/shared';

export class RetainerClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  constructor(private readonly options: RetainerClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.fetchImpl = (input, init) => maintenanceFetch(fetcher, input, init);
  }
  protected headers(): Record<string, string> {
    if (this.options.accessToken) {
      return {
        authorization: `Bearer ${this.options.accessToken}`,
        ...(this.options.workspace ? { 'X-Retainer-Workspace': this.options.workspace } : {}),
        ...(this.options.remote
          ? {
              'X-Retainer-Remote': '1',
              'X-Retainer-CLI-Reason': new URLSearchParams({
                reason: this.options.remote.reason ?? '',
              }).toString(),
            }
          : {}),
        ...(this.options.approval ? { 'X-Retainer-Approval': this.options.approval } : {}),
      };
    }
    if (this.options.apiKey) return { authorization: `Bearer ${this.options.apiKey}` };
    return this.options.workspace
      ? { 'X-Retainer-Client': 'web', 'X-Retainer-Workspace': this.options.workspace }
      : { 'X-Retainer-Client': 'web' };
  }
  /** `isResult` lets an error status whose body is a result come back as one. */
  protected async request<T>(
    path: string,
    init: RequestInit = {},
    isResult?: (body: unknown) => boolean,
  ): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      credentials: this.options.credentials ?? 'same-origin',
      headers: {
        ...this.headers(),
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...init.headers,
      },
    });
    if (response.status === 204) return undefined as T;
    const failure = (...args: ConstructorParameters<typeof RetainerApiError>) => {
      if (response.status === 401 && path !== '/auth/session') this.options.onUnauthorized?.();
      return new RetainerApiError(...args);
    };
    const body = (await response.json().catch((error: unknown) => {
      init.signal?.throwIfAborted();
      if (error instanceof Error && error.name === 'AbortError') throw error;
      if (!response.ok || error instanceof SyntaxError) {
        throw failure(
          response.ok ? 502 : response.status,
          'invalid_response',
          'Retainer returned an unexpected response.',
        );
      }
      if (error instanceof TypeError) throw new RetainerNetworkError(error);
      throw error;
    })) as {
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
    } | null;
    if (!response.ok && !isResult?.(body)) {
      throw failure(
        response.status,
        body?.error?.code ?? 'request_failed',
        body?.error?.message ?? response.statusText,
        body?.error?.details,
      );
    }
    return body as T;
  }
  private query(path: string, params: Record<string, unknown>, signal?: AbortSignal) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) qs.set(k, String(v));
    return { path: `${path}${qs.size ? `?${qs}` : ''}`, signal };
  }
  protected get<T>(path: string, params: Record<string, unknown> = {}, signal?: AbortSignal) {
    const q = this.query(path, params, signal);
    return this.request<T>(q.path, { signal });
  }
  protected send<T>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    idempotencyKey?: string,
  ) {
    return this.request<T>(path, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
      headers: idempotencyKey ? { 'idempotency-key': idempotencyKey } : {},
    });
  }
  private post<T>(path: string, body?: unknown, signal?: AbortSignal, idempotencyKey?: string) {
    return this.send<T>('POST', path, body, signal, idempotencyKey);
  }
  getCalendar(input: CalendarQuery, signal?: AbortSignal) {
    return this.post<CalendarResult>('/v1/calendar/query', input, signal);
  }
  recordCalendar(
    id: string,
    options: PageOptions & { period?: 'upcoming' | 'past' } = {},
    signal?: AbortSignal,
  ) {
    return this.get<{ items: CalendarEntryReference[]; nextCursor: string | null }>(
      `/v1/records/${encodeURIComponent(id)}/calendar`,
      options,
      signal,
    );
  }
  registerMemberCalendar(input: {
    account: string;
    email: string;
    timeZone?: string;
    syncInterval: number;
  }) {
    return this.post<{ id: string; generation: number }>('/v1/extensions/calendar/member', input);
  }
  registerResourceCalendar(input: {
    key: string;
    name: string;
    record?: string;
    timeZone?: string;
    syncInterval?: number;
  }) {
    return this.post<{ id: string; generation: number }>(
      '/v1/extensions/calendar/resources',
      input,
    );
  }
  beginCalendarObservation(input: {
    calendar: string;
    generation: number;
    /** The source revision read with the choices (calendars spec 5.7). */
    sources?: number;
    window?: { from: string; to: string };
  }) {
    const { window, ...calendar } = input;
    return this.post<{ token: number; generation: number }>(
      window ? '/v1/extensions/calendar/scans' : '/v1/extensions/calendar/observations',
      { ...calendar, ...window },
    );
  }
  syncCalendarCopies(input: { token: number; generation: number; copies: CalendarCopy[] }) {
    return this.post<{ accepted: number; entries: Record<string, string> }>(
      '/v1/extensions/calendar/copies',
      input,
    );
  }
  ownCalendarCopy(entry: string, includeCancelled = false) {
    return this.get<{ calendar: string; sourceItemId: string; generation: number }>(
      `/v1/extensions/calendar/entries/${encodeURIComponent(entry)}/copy`,
      { includeCancelled },
    );
  }
  calendarGuestEmails(records: string[]) {
    return this.post<{ emails: string[] }>('/v1/extensions/calendar/guest-emails', { records });
  }
  /** A provider reads the member's source choices (calendars spec 5.7). */
  calendarSources(calendar: string) {
    return this.get<{ revision: number; sources: CalendarSource[] }>(
      `/v1/extensions/calendar/calendars/${encodeURIComponent(calendar)}/sources`,
    );
  }
  /** A provider replaces its list of the member's source calendars. */
  reportCalendarSources(
    calendar: string,
    input: {
      generation: number;
      listed: boolean;
      sources: { key: string; name: string; primary: boolean }[];
    },
  ) {
    return this.send<{ revision: number; sources: CalendarSource[] }>(
      'PUT',
      `/v1/extensions/calendar/calendars/${encodeURIComponent(calendar)}/sources`,
      input,
    );
  }
  /** The caller's own member calendars and their sources. */
  memberCalendarSources(signal?: AbortSignal) {
    return this.get<MemberCalendarSources>('/v1/calendar/sources', undefined, signal);
  }
  /** Saves the caller's choices for one of their own calendars. */
  saveCalendarSources(
    calendar: string,
    input: { revision: number; modes: Record<string, CalendarSourceMode> },
  ) {
    return this.send<{ revision: number; sources: CalendarSource[] }>(
      'PUT',
      `/v1/calendar/sources/${encodeURIComponent(calendar)}`,
      input,
    );
  }
  completeCalendarObservation(calendar: string, input: { token: number; generation: number }) {
    return this.post<{ completed: boolean }>(
      `/v1/extensions/calendar/calendars/${encodeURIComponent(calendar)}/synced`,
      input,
    );
  }
  /** Health reports database outages in its response body, including HTTP 503. */
  async health(): Promise<HealthResponse> {
    const response = await this.fetchImpl(`${this.baseUrl}/health`);
    if (await isMaintenance(response)) {
      throw new RetainerApiError(503, 'maintenance', 'Retainer is updating. Please retry shortly.');
    }
    return (await response.json()) as HealthResponse;
  }
  signIn(key: string) {
    return this.post<Session>('/auth/session', { key });
  }
  signOut() {
    return this.request<{ signedOut: true }>('/auth/session', { method: 'DELETE' });
  }
  me(signal?: AbortSignal) {
    return this.get<Session>('/v1/me', {}, signal);
  }
  schema(signal?: AbortSignal) {
    return this.get<SchemaDescription>('/v1/schema', {}, signal);
  }
  /** What Retainer tells every agent that connects: instructions, tools and guides. */
  agentBriefing(signal?: AbortSignal) {
    return this.get<AgentBriefing>('/v1/agent-briefing', {}, signal);
  }
  templates(signal?: AbortSignal) {
    return this.get<{ templates: TemplateView[] }>('/v1/templates', {}, signal);
  }
  applyTemplate(name: string) {
    return this.post<SchemaChangeResult>(`/v1/templates/${encodeURIComponent(name)}/apply`);
  }
  queryRecords(object: string, input: QueryInput = {}, signal?: AbortSignal) {
    return this.post<RecordPage>(`/v1/objects/${encodeURIComponent(object)}/query`, input, signal);
  }
  record(
    id: string,
    include: string[] = ['provenance', 'relationReferences'],
    signal?: AbortSignal,
  ) {
    return this.get<PresentedRecord>(
      `/v1/records/${encodeURIComponent(id)}`,
      { include: include.join(',') },
      signal,
    );
  }
  linkedRecords(id: string, options: PageOptions & { object?: string } = {}) {
    const { signal, ...query } = options;
    return this.get<LinkedRecordPage>(
      `/v1/records/${encodeURIComponent(id)}/linked`,
      query,
      signal,
    );
  }
  createRecord(
    object: string,
    input: { values: Record<string, unknown>; source?: string; bindings?: BindingWriteStamp },
    idempotencyKey?: string,
  ) {
    return this.post<WriteResponse>(
      `/v1/objects/${encodeURIComponent(object)}/records`,
      input,
      undefined,
      idempotencyKey,
    );
  }
  upsertRecord(object: string, input: UpsertInput & { bindings?: BindingWriteStamp }) {
    return this.post<WriteResponse>(`/v1/objects/${encodeURIComponent(object)}/upsert`, input);
  }
  /** Saves several records. The result at each index is its write response or error. */
  upsertRecords(items: UpsertRecordsItem[]) {
    return this.post<UpsertRecordsResponse>('/v1/records/upsert', { items });
  }
  patchRecord(id: string, input: PatchInput & { bindings?: BindingWriteStamp }) {
    return this.request<WriteResponse>(`/v1/records/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  }
  /** What deleting the record would delete with it; changes nothing. */
  deleteImpact(id: string, signal?: AbortSignal) {
    return this.get<DeleteImpact>(
      `/v1/records/${encodeURIComponent(id)}/delete-impact`,
      {},
      signal,
    );
  }
  previewRecordAction(input: RecordActionInput, signal?: AbortSignal) {
    return this.post<RecordActionPreview>('/v1/record-actions', input, signal);
  }
  confirmRecordAction(input: ConfirmRecordActionInput) {
    return this.post<DeleteRecordResult | MergeResult>('/v1/record-actions/confirm', input);
  }
  /** Asks a person to delete records; the request waits in the review inbox. */
  requestDeletion(input: { recordIds: string[]; reason: string }) {
    return this.post<DeletionRequestDetail & { reviewUrl?: string }>(
      '/v1/deletion-requests',
      input,
    );
  }
  deletionRequest(id: string, signal?: AbortSignal) {
    return this.get<DeletionRequestDetail>(
      `/v1/deletion-requests/${encodeURIComponent(id)}`,
      {},
      signal,
    );
  }
  /** A signed-in person's approval of the request as last read. */
  approveDeletion(id: string, fingerprint: string) {
    return this.post<DeletionDecision>(`/v1/deletion-requests/${encodeURIComponent(id)}/approve`, {
      fingerprint,
    });
  }
  declineDeletion(id: string) {
    return this.post<DeletionDecision>(`/v1/deletion-requests/${encodeURIComponent(id)}/decline`);
  }
  /** What deleting several records together would delete with them. */
  bulkDeleteImpact(ids: string[], signal?: AbortSignal) {
    return this.post<BulkDeleteImpact>('/v1/records/delete-impact', { ids }, signal);
  }
  /** The total and requested aggregates over the records a filter matches. */
  aggregate(object: string, input: AggregateInput = {}, signal?: AbortSignal) {
    return this.post<AggregateResult>(
      `/v1/objects/${encodeURIComponent(object)}/aggregate`,
      input,
      signal,
    );
  }
  deleteRecord(id: string, bindings?: BindingWriteStamp) {
    return this.request<DeleteRecordResult>(`/v1/records/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      ...(bindings ? { body: JSON.stringify({ bindings }) } : {}),
    });
  }
  /** The object's saved views the caller can see, in their saved order. */
  views(object: string, signal?: AbortSignal) {
    return this.get<{ views: SavedView[] }>(
      `/v1/objects/${encodeURIComponent(object)}/views`,
      {},
      signal,
    );
  }
  view(id: string, signal?: AbortSignal) {
    return this.get<SavedView>(`/v1/views/${encodeURIComponent(id)}`, {}, signal);
  }
  voiceAgents(signal?: AbortSignal) {
    return this.get<VoiceAgentList>('/v1/voice-agents', {}, signal);
  }
  voiceAgent(id: string, signal?: AbortSignal) {
    return this.get<VoiceAgentDetail>(`/v1/voice-agents/${encodeURIComponent(id)}`, {}, signal);
  }
  publishVoiceAgent(id: string, proposalId: string) {
    return this.post<{ versionId: string }>(`/v1/voice-agents/${encodeURIComponent(id)}/publish`, {
      proposalId,
    });
  }
  addCustomerWebLink(id: string) {
    return this.post<CustomerWebLink>(`/v1/voice-agents/${encodeURIComponent(id)}/lines`);
  }
  removeCustomerWebLink(id: string, lineId: string) {
    return this.send<{ removed: true }>(
      'DELETE',
      `/v1/voice-agents/${encodeURIComponent(id)}/lines/${encodeURIComponent(lineId)}`,
    );
  }
  /** One conversation with what the agent knew, said and did. */
  customerConversation(id: string, signal?: AbortSignal) {
    return this.get<import('@retainer/shared').CustomerConversationDetail>(
      `/v1/customer-conversations/${encodeURIComponent(id)}`,
      {},
      signal,
    );
  }
  customerConversations(
    input: { agentId?: string; cursor?: string; limit?: number } = {},
    signal?: AbortSignal,
  ) {
    return this.get<CustomerConversationList>('/v1/customer-conversations', input, signal);
  }
  pauseVoiceAgent(id: string, paused: boolean) {
    return this.post<{ paused: boolean }>(`/v1/voice-agents/${encodeURIComponent(id)}/pause`, {
      paused,
    });
  }
  testCustomerCall(id: string, input: { number?: string; proposalId?: string }) {
    return this.post<CustomerTestAdmission>(`/v1/voice-agents/${encodeURIComponent(id)}/test`, {
      channel: 'voice',
      ...input,
    });
  }
  testCustomerReply(
    id: string,
    input: {
      number?: string;
      proposalId?: string;
      text: string;
      conversationId?: string;
    },
  ) {
    return this.post<CustomerPreviewReply>(`/v1/voice-agents/${encodeURIComponent(id)}/test`, {
      channel: 'text',
      ...input,
    });
  }
  prepareBuild(input: PrepareBuildInput) {
    return this.post<PrepareBuildResult>('/v1/builds', input);
  }
  buildStatus(draftId: string, signal?: AbortSignal) {
    return this.get<BuildStatus>(`/v1/builds/${encodeURIComponent(draftId)}/status`, {}, signal);
  }
  featureBuild(draftId: string, signal?: AbortSignal) {
    return this.get<FeatureBuildReview>(`/v1/builds/${encodeURIComponent(draftId)}`, {}, signal);
  }
  keepFeatureBuild(draftId: string, action: FeatureBuildAction) {
    return this.post<FeatureBuildReceipt>(`/v1/builds/${encodeURIComponent(draftId)}/keep`, {
      action,
    });
  }
  checkView(draft: unknown, object?: string, signal?: AbortSignal) {
    return this.post<ViewCheckResult>(
      object ? `/v1/objects/${encodeURIComponent(object)}/views/check` : '/v1/views/check',
      draft,
      signal,
    );
  }
  createView(object: string, input: CreateViewInput, build?: BuildContext) {
    return this.post<SavedView>(`/v1/objects/${encodeURIComponent(object)}/views`, {
      ...input,
      build,
    });
  }
  /** Changes only the keys given; `null` clears a setting. */
  updateView(id: string, input: UpdateViewInput, build?: BuildContext) {
    return this.request<SavedView>(`/v1/views/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ ...input, build }),
    });
  }
  deleteView(id: string) {
    return this.request<{ id: string; deleted: true }>(`/v1/views/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }
  /** Merges `input.recordId` into `id`, which survives. Retrying with the same key is safe. */
  mergeRecords(id: string, input: MergeInput, idempotencyKey?: string) {
    return this.post<MergeResult>(
      `/v1/records/${encodeURIComponent(id)}/merge`,
      input,
      undefined,
      idempotencyKey,
    );
  }
  search(input: SearchInput, signal?: AbortSignal) {
    return this.post<SearchResult>('/v1/search', input, signal);
  }
  context(
    id: ProfileAlias,
    input?: ContextInput,
    signal?: AbortSignal,
  ): Promise<ProfileContextPack>;
  context(id: string, input?: ContextInput, signal?: AbortSignal): Promise<ContextPack>;
  context(id: string, input: ContextInput = {}, signal?: AbortSignal) {
    return this.get<ContextPack | ProfileContextPack>(
      `/v1/records/${encodeURIComponent(id)}/context`,
      input,
      signal,
    );
  }
  mergeSuggestion(id: string, keep: string) {
    return this.post<MergeResult>(`/v1/review/merges/${encodeURIComponent(id)}/merge`, { keep });
  }
  dismissMergeSuggestion(id: string) {
    return this.post<MergeSuggestionDecision>(
      `/v1/review/merges/${encodeURIComponent(id)}/dismiss`,
    );
  }
  review(
    options: Omit<PageOptions, 'cursor'> &
      Partial<Record<`${ReviewCollection}Cursor`, string>> = {},
  ) {
    const { signal, ...params } = options;
    return this.get<ReviewQueue>('/v1/review', params, signal);
  }
  assertion(id: string, signal?: AbortSignal) {
    return this.get<AssertionView>(`/v1/assertions/${encodeURIComponent(id)}`, {}, signal);
  }
  decideAssertion(id: string, decision: 'accept' | 'reject') {
    return this.post<DecisionResult>(`/v1/assertions/${encodeURIComponent(id)}/${decision}`);
  }
  assertions(id: string, options: PageOptions & { field?: string } = {}) {
    const { signal, ...params } = options;
    return this.get<Page<AssertionView>>(
      `/v1/records/${encodeURIComponent(id)}/assertions`,
      params,
      signal,
    );
  }
  /**
   * Events attached directly to a record, newest first, each with how it is
   * attached (`via`). `link` narrows to participant, about or field.
   */
  recordEvents(id: string, options: PageOptions & { link?: EventAttachment } = {}) {
    const { signal, ...params } = options;
    return this.get<AttachedEventPage>(
      `/v1/records/${encodeURIComponent(id)}/events`,
      params,
      signal,
    );
  }
  /**
   * A record's timeline (8): events (direct and rolled up, with `via`),
   * values asserted for its fields and its facts, newest first. Filters for
   * one kind (`fields`, `eventTypes`) leave the others out unless `types`
   * names them.
   */
  timeline(
    id: string,
    options: PageOptions & {
      types?: TimelineItemKind[];
      fields?: string[];
      eventTypes?: string[];
      from?: string;
      to?: string;
    } = {},
  ) {
    const { signal, types, fields, eventTypes, ...params } = options;
    return this.get<TimelinePage>(
      `/v1/records/${encodeURIComponent(id)}/timeline`,
      {
        ...params,
        types: types?.join(','),
        fields: fields?.join(','),
        eventTypes: eventTypes?.join(','),
      },
      signal,
    );
  }
  /**
   * A record's current facts, or a profile's: `workspace` for workspace
   * memory, `me` for the caller's personal memory (personal memory spec 4.4).
   */
  facts(id: string, options: PageOptions = {}) {
    const { signal, ...params } = options;
    return this.get<FactPlace & { facts: PresentedFact[]; nextCursor: string | null }>(
      `/v1/records/${encodeURIComponent(id)}/facts`,
      params,
      signal,
    );
  }
  /**
   * Adds a fact to a record or a profile (`workspace`, `me`). `supersedes`
   * replaces a current fact: on the same record it corrects it, elsewhere it
   * moves it (4.9).
   */
  remember(
    id: string,
    input: { text: string; source?: string; quote?: string; supersedes?: string },
    idempotencyKey?: string,
  ) {
    return this.post<{ fact: PresentedFact }>(
      `/v1/records/${encodeURIComponent(id)}/facts`,
      input,
      undefined,
      idempotencyKey,
    );
  }
  retractFact(id: string) {
    return this.request<{ id: string; deleted: true }>(`/v1/facts/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }
  /** A record's comments, newest first, with their total. A merged ID follows the merge. */
  listComments(id: string, options: PageOptions = {}) {
    const { signal, ...params } = options;
    return this.get<CommentPage>(`/v1/records/${encodeURIComponent(id)}/comments`, params, signal);
  }
  /** Adds a comment (a `user` key only). Retrying with the same key adds it once. */
  addComment(id: string, input: { body: string }, idempotencyKey?: string) {
    return this.post<PresentedComment>(
      `/v1/records/${encodeURIComponent(id)}/comments`,
      input,
      undefined,
      idempotencyKey,
    );
  }
  /** Edits a comment's body; its author only. */
  editComment(id: string, input: { body: string }, idempotencyKey?: string) {
    return this.send<PresentedComment>(
      'PATCH',
      `/v1/comments/${encodeURIComponent(id)}`,
      input,
      undefined,
      idempotencyKey,
    );
  }
  /** Deletes a comment; its author, or a `user` key with `admin`. */
  deleteComment(id: string, idempotencyKey?: string) {
    return this.send<{ id: string; deleted: true }>(
      'DELETE',
      `/v1/comments/${encodeURIComponent(id)}`,
      undefined,
      undefined,
      idempotencyKey,
    );
  }
  /** One live event: the record with its built-in columns and links. */
  event(id: string, signal?: AbortSignal) {
    return this.get<PresentedRecord>(`/v1/events/${encodeURIComponent(id)}`, {}, signal);
  }
  /** Events, new records and grouped record writes, newest added first. */
  workspaceFeed(input: WorkspaceFeedInput = {}, signal?: AbortSignal): Promise<WorkspaceFeedPage> {
    return this.post<WorkspaceFeedPage>('/v1/feed/query', input, signal);
  }
  /** Withdraws the field assertions on a Home update card and recomputes affected fields. */
  revertFeedUpdate(id: string, input: { recordId: string; assertionIds: string[] }) {
    return this.post<{ id: string; retractedAssertions: number }>(
      `/v1/feed/${encodeURIComponent(id)}/revert`,
      input,
    );
  }

  /**
   * Events of every event type in one page, newest first (`POST /v1/events/query`).
   * Filters take `type`, `occurredAt`, `channel` and `externalId`; `linked` finds
   * the events attached to one record.
   */
  queryEvents(input: EventQueryInput = {}, signal?: AbortSignal) {
    return this.post<EventPage>('/v1/events/query', input, signal);
  }
  /**
   * Logs an event; idempotent by channel and externalId. After creating an
   * unmatched person, re-log with the same handle/role and their recordId.
   * `added.participants.matched` includes participants resolved in place.
   */
  logEvent(input: LogEventInput) {
    return this.post<LogEventResult>('/v1/events', input);
  }
  /** Apply or clear an admin correction on the current revision of a synced event. */
  correctSourceEvent(id: string, input: import('@retainer/shared').SourceEventCorrection) {
    return this.post<import('@retainer/shared').SourceEventCorrectionResult>(
      `/v1/events/${encodeURIComponent(id)}/correction`,
      input,
    );
  }

  /**
   * Moves events to another event type, keeping their IDs, identities, links
   * and the claims that cite them (`POST /v1/events/move`). Moving needs a
   * `user` key with the `admin` scope; `dryRun: true` reports the plan with
   * `schema:write` and changes nothing.
   */
  moveEvents(input: MoveEventsInput) {
    return this.post<MoveEventsResult>('/v1/events/move', input);
  }
  /**
   * Adds links and retries eligible unmatched participants in place; idempotent.
   * Successful resolutions are included in `added.participants.matched`.
   */
  addEventLinks(
    id: string,
    input: { participants?: Participant[]; about?: string[]; bindings?: BindingWriteStamp },
  ) {
    return this.post<PresentedRecord & { added: AddedLinks }>(
      `/v1/events/${encodeURIComponent(id)}/links`,
      input,
    );
  }
  /** Removes one participant (a person's key only). */
  removeParticipant(id: string, participantId: string) {
    return this.request<PresentedRecord>(
      `/v1/events/${encodeURIComponent(id)}/participants/${encodeURIComponent(participantId)}`,
      { method: 'DELETE' },
    );
  }
  /** Removes a record from an event's `about` list (a person's key only). */
  removeAbout(id: string, recordId: string) {
    return this.request<PresentedRecord>(
      `/v1/events/${encodeURIComponent(id)}/about/${encodeURIComponent(recordId)}`,
      { method: 'DELETE' },
    );
  }
  /** Deletes an event and retracts the claims that cite it. */
  deleteEvent(id: string, bindings?: BindingWriteStamp) {
    return this.request<RetractEventResult>(`/v1/events/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      ...(bindings ? { body: JSON.stringify({ bindings }) } : {}),
    });
  }
  claims(
    id: string,
    options: Omit<PageOptions, 'cursor'> & {
      assertionsCursor?: string;
      factsCursor?: string;
      /** `false` leaves out the event's own logged values, which cite it too. */
      own?: boolean;
    } = {},
  ) {
    const { signal, ...params } = options;
    return this.get<{
      assertions: AssertionView[];
      facts: PresentedFact[];
      nextCursors: { assertions: string | null; facts: string | null };
    }>(`/v1/events/${encodeURIComponent(id)}/claims`, params, signal);
  }
  createFileIntent(input: import('@retainer/shared').FileUploadInput, idempotencyKey: string) {
    return this.post<{ id: string; upload: import('@retainer/shared').FileTransfer }>(
      '/v1/files/intents',
      input,
      undefined,
      idempotencyKey,
    );
  }
  finalizeFile(id: string) {
    return this.post<import('@retainer/shared').FileView & { state: 'ready' }>(
      `/v1/files/${encodeURIComponent(id)}/finalize`,
    );
  }
  // Recording (recording spec §9). Parts go straight to storage: ask for an
  // address with `recordingPart`, PUT the bytes with its headers, then seal.
  recorderIdentity(signal?: AbortSignal) {
    return this.get<import('@retainer/shared').RecorderIdentityView>('/v1/recorder/me', {}, signal);
  }
  /** People to add to a meeting, by name or the start of an email; recorder logins only. */
  recorderPeople(q: string, signal?: AbortSignal) {
    return this.get<import('@retainer/shared').RecorderPeopleView>(
      '/v1/recorder/people',
      { q },
      signal,
    );
  }
  revokeRecorderSession() {
    return this.send<void>('DELETE', '/v1/recorder/session');
  }
  recordingConfig(signal?: AbortSignal) {
    return this.get<import('@retainer/shared').RecordingConfig>(
      '/v1/recordings/config',
      {},
      signal,
    );
  }
  recordingSettings(signal?: AbortSignal) {
    return this.get<import('@retainer/shared').RecordingSettings>(
      '/v1/recordings/settings',
      {},
      signal,
    );
  }
  recordingNotesPlan() {
    return this.post<import('@retainer/shared').RecordingNotesPlan>(
      '/v1/recordings/settings/notes-plan',
      {},
    );
  }
  recordingNotes(id: string, signal?: AbortSignal) {
    return this.get<import('@retainer/shared').RecordingNotes>(
      `/v1/recordings/${encodeURIComponent(id)}/notes`,
      {},
      signal,
    );
  }
  updateRecordingSettings(input: import('@retainer/shared').RecordingSettingsInput) {
    return this.send<import('@retainer/shared').RecordingSettings>(
      'PUT',
      '/v1/recordings/settings',
      input,
    );
  }
  /** Who is recording a meeting now (§5.4), before starting another recording of it. */
  activeRecordings(meeting: { calendarEntry?: string; meetingUrl?: string }, signal?: AbortSignal) {
    return this.get<{ recordings: import('@retainer/shared').RecordingElsewhere[] }>(
      '/v1/recordings/active',
      meeting,
      signal,
    );
  }
  startRecording(input: import('@retainer/shared').StartRecordingInput) {
    return this.post<import('@retainer/shared').StartRecordingResult>('/v1/recordings', input);
  }
  recordings(
    options: { all?: boolean; before?: string; limit?: number; outstanding?: boolean } = {},
    signal?: AbortSignal,
  ) {
    return this.get<{
      recordings: import('@retainer/shared').RecordingView[];
      nextBefore: string | null;
    }>('/v1/recordings', options, signal);
  }
  recording(id: string, signal?: AbortSignal) {
    return this.get<import('@retainer/shared').RecordingView>(
      `/v1/recordings/${encodeURIComponent(id)}`,
      {},
      signal,
    );
  }
  updateRecording(id: string, input: import('@retainer/shared').UpdateRecordingInput) {
    return this.send<import('@retainer/shared').RecordingView>(
      'PATCH',
      `/v1/recordings/${encodeURIComponent(id)}`,
      input,
    );
  }
  recordingPart(id: string, part: import('@retainer/shared').RecordingPartInput) {
    return this.post<import('@retainer/shared').RecordingPartTransfer>(
      `/v1/recordings/${encodeURIComponent(id)}/parts`,
      part,
    );
  }
  sealRecording(id: string, input: import('@retainer/shared').SealRecordingInput) {
    return this.post<import('@retainer/shared').RecordingView>(
      `/v1/recordings/${encodeURIComponent(id)}/seal`,
      input,
    );
  }
  /** Seal a parts recording with what arrived, or wake the provider check for a Recall capture. */
  finishRecording(id: string) {
    return this.post<import('@retainer/shared').RecordingView>(
      `/v1/recordings/${encodeURIComponent(id)}/finish`,
    );
  }
  discardRecording(id: string) {
    return this.send<import('@retainer/shared').RecordingView>(
      'DELETE',
      `/v1/recordings/${encodeURIComponent(id)}`,
    );
  }
  retryRecording(id: string) {
    return this.post<import('@retainer/shared').RecordingView>(
      `/v1/recordings/${encodeURIComponent(id)}/retry`,
    );
  }
  /** Add without text (§4.1): logs the event with no transcript. */
  logRecordingWithoutText(id: string) {
    return this.post<import('@retainer/shared').RecordingView>(
      `/v1/recordings/${encodeURIComponent(id)}/log`,
    );
  }
  recordingTranscript(id: string, after?: number, signal?: AbortSignal) {
    return this.get<import('@retainer/shared').RecordingTranscriptPage>(
      `/v1/recordings/${encodeURIComponent(id)}/transcript`,
      { after },
      signal,
    );
  }
  recordingPlayback(id: string) {
    return this.post<import('@retainer/shared').RecordingPlayback>(
      `/v1/recordings/${encodeURIComponent(id)}/playback`,
    );
  }
  transcribeRecording(id: string) {
    return this.post<import('@retainer/shared').RecordingView>(
      `/v1/recordings/${encodeURIComponent(id)}/transcribe`,
    );
  }
  nameRecordingSpeakers(id: string, input: import('@retainer/shared').NameSpeakersInput) {
    return this.send<import('@retainer/shared').RecordingView>(
      'PUT',
      `/v1/recordings/${encodeURIComponent(id)}/speakers`,
      input,
    );
  }
  eraseRecordingAudio(id: string) {
    return this.send<import('@retainer/shared').RecordingView>(
      'DELETE',
      `/v1/recordings/${encodeURIComponent(id)}/audio`,
    );
  }
  file(id: string, signal?: AbortSignal) {
    return this.get<import('@retainer/shared').FileView>(
      `/v1/files/${encodeURIComponent(id)}`,
      {},
      signal,
    );
  }
  downloadFile(id: string) {
    return this.post<import('@retainer/shared').FileTransfer>(
      `/v1/files/${encodeURIComponent(id)}/download`,
    );
  }
  extensionCatalog(signal?: AbortSignal) {
    return this.get<{
      releases: {
        manifest: ExtensionManifest;
        digest: string;
        actorCeiling: string;
        bindingProposal?: { choices: ExtensionBindingChoices; proposedBy: Actor };
      }[];
    }>('/v1/extensions/catalog', {}, signal);
  }
  verifySource(installationId: string, input: { sharing: 'workspace'; accountId?: string }) {
    return this.post<{
      sourceAccountId: string;
      provider: string;
      identity: string;
      sharing: 'workspace';
    }>(`/v1/extensions/${encodeURIComponent(installationId)}/source/verify`, input);
  }
  reserveSourceItem(
    installationId: string,
    input: { sourceAccountId: string; externalId: string },
  ) {
    return this.post<{ sourceItemId: string }>(
      `/v1/extensions/${encodeURIComponent(installationId)}/source-items`,
      input,
    );
  }
  sourceConnection(installationId: string) {
    return this.get<{
      sourceAccountId: string;
      provider: string;
      identity: 'account' | 'global-resource';
    }>(`/v1/extensions/${encodeURIComponent(installationId)}/source`);
  }
  sourceSyncStatus(installationId: string, signal?: AbortSignal) {
    return this.get<import('@retainer/shared').SourceSyncStatus>(
      `/v1/extensions/${encodeURIComponent(installationId)}/source-sync`,
      {},
      signal,
    );
  }
  beginSourceScan(installationId: string, input: import('@retainer/shared').SourceScan) {
    return this.post<{ scanId: string }>(
      `/v1/extensions/${encodeURIComponent(installationId)}/source-sync`,
      input,
    );
  }
  reserveSourceItems(
    installationId: string,
    input: { sourceAccountId: string; externalIds: string[] },
  ) {
    return this.post<{
      items: (
        | {
            externalId: string;
            sourceItemId: string;
            state: string;
            providerRevision: string | null;
          }
        | { externalId: string; code: 'source_deleted' }
      )[];
    }>(`/v1/extensions/${encodeURIComponent(installationId)}/source-items/batch`, input);
  }
  sourceItem(installationId: string, itemId: string) {
    return this.get<import('@retainer/shared').SourceItemView>(
      `/v1/extensions/${encodeURIComponent(installationId)}/source-items/${encodeURIComponent(itemId)}`,
    );
  }
  changes(input: { after?: string; limit?: number; signal?: AbortSignal } = {}) {
    const { signal, ...params } = input;
    return this.get<import('@retainer/shared').ChangePage>('/v1/changes', params, signal);
  }
  change(position: string, signal?: AbortSignal) {
    return this.get<import('@retainer/shared').RecordChange>(
      `/v1/changes/${encodeURIComponent(position)}`,
      {},
      signal,
    );
  }
  gmailImportWindow(installationId: string) {
    return this.get<{ from: number; through?: number }>(
      `/v1/extensions/${encodeURIComponent(installationId)}/runtime/gmail/window`,
    );
  }
  gmailTarget(installationId: string, additionId: string | null, complete = false) {
    return this.post<{
      target: { id: string; email: string; from: number; through: number } | null;
    }>(`/v1/extensions/${encodeURIComponent(installationId)}/runtime/gmail/target`, {
      additionId,
      complete,
    });
  }
  /**
   * Draft or send an email from the run's member mailbox. Gmail tool runs only;
   * the server builds the message and keys it to the tool job, so a retry
   * finishes the same message.
   */
  composeGmail(installationId: string, input: GmailComposeInput) {
    return this.post<GmailComposeResult>(
      `/v1/extensions/${encodeURIComponent(installationId)}/runtime/gmail/compose`,
      input,
    );
  }
  releaseGmailConnection(installationId: string) {
    return this.post<{ released: true }>(
      `/v1/extensions/${encodeURIComponent(installationId)}/runtime/gmail/release`,
      {},
    );
  }
  prepareGmailMessage(
    installationId: string,
    input: {
      from: string[];
      to: string[];
      occurredAt: string;
      messageId: string;
      threadId?: string;
      sourceItemId: string;
    },
  ) {
    return this.post<{ prepared: boolean }>(
      `/v1/extensions/${encodeURIComponent(installationId)}/runtime/gmail/prepare`,
      input,
    );
  }
  appendGmailMessage(
    installationId: string,
    input: {
      sourceItemId: string;
      from: string[];
      to: string[];
      messageId: string;
      threadId: string;
      sent?: boolean;
      rfcMessageId?: string;
      occurredAt: string;
      originalDate?: string;
      subject: string;
      body: string;
      targetEmail?: string;
      targetPersonId?: string;
    },
  ) {
    return this.post<
      | { kind: 'imported'; messageId: string; eventId: string; created: boolean }
      | { kind: 'no_match' | 'removed' }
    >(`/v1/extensions/${encodeURIComponent(installationId)}/runtime/gmail/messages`, input);
  }
  /** The full text behind an event (an email's body, a transcript), or its thread's, oldest first. */
  eventContent(eventId: string, after?: string, signal?: AbortSignal) {
    return this.get<import('@retainer/shared').EventContentPage>(
      `/v1/events/${encodeURIComponent(eventId)}/content`,
      { after },
      signal,
    );
  }
  prepareSourceItem(installationId: string, itemId: string, participants: string[]) {
    return this.post<{ prepared: true }>(
      `/v1/extensions/${encodeURIComponent(installationId)}/source-items/${encodeURIComponent(itemId)}/prepare`,
      { participants },
    );
  }
  markSourceUnavailable(
    installationId: string,
    itemId: string,
    input: { status: 'unavailable' | 'deleted'; evidence?: 'provider_event' | 'definitive_lookup' },
  ) {
    return this.post<{
      state: string;
      invalidated: import('@retainer/shared').SourceEventResult['invalidated'];
    }>(
      `/v1/extensions/${encodeURIComponent(installationId)}/source-items/${encodeURIComponent(itemId)}/unavailable`,
      input,
    );
  }
  sourceRecoveryItems(installationId: string, options: PageOptions = {}) {
    const { signal, ...params } = options;
    return this.get<{
      items: { sourceItemId: string; state: string }[];
      nextCursor: string | null;
    }>(`/v1/extensions/${encodeURIComponent(installationId)}/source-items`, params, signal);
  }
  syncSourceEvent(installationId: string, input: import('@retainer/shared').SourceEventImport) {
    return this.post<
      import('@retainer/shared').SourceEventResult | { skipped: true; sourceItemId: string }
    >(`/v1/extensions/${encodeURIComponent(installationId)}/source-events`, input);
  }
  sourceTaskSchema(installationId: string) {
    return this.get<import('@retainer/extension').SourceTaskSchema>(
      `/v1/extensions/${encodeURIComponent(installationId)}/source-tasks/schema`,
    );
  }
  syncSourceTasks(
    installationId: string,
    itemId: string,
    input: import('@retainer/extension').SourceTaskBatchInput,
  ) {
    return this.post<import('@retainer/extension').SourceTaskBatchResult>(
      `/v1/extensions/${encodeURIComponent(installationId)}/source-items/${encodeURIComponent(itemId)}/tasks`,
      input,
    );
  }
  disconnectSource(installationId: string) {
    return this.post<{ disconnected: true }>(
      `/v1/extensions/${encodeURIComponent(installationId)}/source/disconnect`,
    );
  }
  extensions(signal?: AbortSignal) {
    return this.get<{ installations: ExtensionInstallation[] }>('/v1/extensions', {}, signal);
  }
  /** Standalone apps' sidebar links for the workspace's members (extensions spec 8). */
  extensionLinks(signal?: AbortSignal) {
    return this.get<{ links: import('@retainer/extension').ExtensionAppLink[] }>(
      '/v1/extensions/links',
      {},
      signal,
    );
  }
  /**
   * A standalone app's own credential writes its installation's generated
   * secret, with revision CAS (extensions spec 8). A `409 revision_conflict`
   * carries the current revision in its details, never the value.
   */
  writeGeneratedSecret(
    installationId: string,
    name: string,
    input: { expectedRevision: number | null; value: string },
  ) {
    return this.send<{ revision: number }>(
      'PUT',
      `/v1/extensions/${encodeURIComponent(installationId)}/generated-secrets/${encodeURIComponent(name)}`,
      input,
    );
  }
  extension(id: string, signal?: AbortSignal) {
    return this.get<
      ExtensionInstallation & {
        bindingTargets?: { id: string; name: string; fields: { id: string; name: string }[] }[];
        contributions: { kind: string; universalId: string; elementId: string }[];
      }
    >(`/v1/extensions/${encodeURIComponent(id)}`, {}, signal);
  }
  extensionBindings(id: string, signal?: AbortSignal) {
    return this.get<ExtensionBindingPlan>(
      `/v1/extensions/${encodeURIComponent(id)}/bindings`,
      {},
      signal,
    );
  }
  previewExtension(input: ExtensionInstallInput) {
    return this.post<ExtensionPreview>('/v1/extensions/preview', input);
  }
  installExtension(input: ExtensionInstallInput & { planDigest: string }, idempotencyKey: string) {
    return this.post<ExtensionInstallation>('/v1/extensions', input, undefined, idempotencyKey);
  }
  extensionConnections(id: string, signal?: AbortSignal) {
    return this.get<{ connections: ExtensionConnection[] }>(
      `/v1/extensions/${encodeURIComponent(id)}/connections`,
      {},
      signal,
    );
  }
  /** `allowSending` allows Retainer to use the Gmail grant for drafting and sending. */
  authorizeGmail(id: string, historyDays: number, allowSending = false) {
    return this.post<{
      attemptId: string;
      connectLink: string;
      expiresAt: string;
    }>(`/v1/extensions/${encodeURIComponent(id)}/connections/gmail/authorize`, {
      shareGmail: true,
      historyDays,
      allowSending,
    });
  }
  finishGmailAuthorization(id: string, attemptId: string) {
    return this.post<{ pending: true } | { id: string; state: 'connecting' }>(
      `/v1/extensions/${encodeURIComponent(id)}/connections/gmail/complete`,
      { attemptId },
    );
  }
  stageExtensionConnectionSecret(
    id: string,
    input: { connectionId?: string; name: string; value: string },
  ) {
    return this.post<{
      pendingSecretId: string;
      installationId: string;
      connectionId: string;
      expiresAt: string;
    }>(`/v1/extensions/${encodeURIComponent(id)}/connections/secrets`, input);
  }
  connectExtension(id: string, input: ExtensionConnectionInput) {
    return this.post<{ id: string; state: 'connecting' }>(
      `/v1/extensions/${encodeURIComponent(id)}/connections`,
      input,
    );
  }
  /** Start an OAuth connection; navigate the browser to `authorizationUrl`. */
  authorizeExtensionConnection(id: string, input: ExtensionAuthorizeInput) {
    return this.post<ExtensionAuthorization>(
      `/v1/extensions/${encodeURIComponent(id)}/connections/authorize`,
      input,
    );
  }
  /** Finish the OAuth round trip from the callback page, with the provider's code or error. */
  completeExtensionAuthorization(id: string, input: ExtensionAuthorizationCompletion) {
    return this.post<{ id: string; state: 'connecting' } | { cancelled: true }>(
      `/v1/extensions/${encodeURIComponent(id)}/connections/authorize/complete`,
      input,
    );
  }
  /** Hide the release notice the member saw; `at` is `releaseNotice.at`, unchanged. */
  dismissReleaseNotice(id: string, connection: string, at: string) {
    return this.post<{ dismissed: true }>(
      `/v1/extensions/${encodeURIComponent(id)}/connections/${encodeURIComponent(connection)}/release-notice/dismiss`,
      { at },
    );
  }
  /** The operator's OAuth client, for a live run whose function holds the token secret. */
  extensionOAuthClient(id: string) {
    return this.get<ExtensionOAuthClient>(
      `/v1/extensions/${encodeURIComponent(id)}/runtime/oauth-client`,
    );
  }
  disconnectExtension(id: string, connection: string) {
    return this.send<{ disconnected: true }>(
      'DELETE',
      `/v1/extensions/${encodeURIComponent(id)}/connections/${encodeURIComponent(connection)}`,
    );
  }
  extensionRuns(
    id: string,
    options: PageOptions & {
      connection?: string;
      status?: 'active' | 'succeeded' | 'failed' | 'cancelled';
    } = {},
  ) {
    const { signal, ...params } = options;
    return this.get<{
      runs: {
        id: string;
        functionId: string;
        functionName?: string | null;
        triggerKind?: string;
        connectionId: string | null;
        status: string;
        attempt: number;
        generation: number;
        releaseDigest: string;
        code: string | null;
        createdAt: string;
        updatedAt: string;
      }[];
      nextCursor: string | null;
    }>(`/v1/extensions/${encodeURIComponent(id)}/runs`, params, signal);
  }
  inspectExtensionRun(id: string, runId: string, signal?: AbortSignal) {
    return this.get<ExtensionRunInspection>(
      `/v1/extensions/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}`,
      {},
      signal,
    );
  }
  extensionRecordButtons(object: string, signal?: AbortSignal) {
    return this.get<{ buttons: ExtensionRecordButton[] }>(
      '/v1/extensions/record-buttons',
      { object },
      signal,
    );
  }

  runExtensionRecordButton(button: ExtensionRecordButton, recordId: string) {
    return this.post<{ id: string }>(
      `/v1/extensions/${encodeURIComponent(button.installationId)}/record-buttons/${encodeURIComponent(button.functionId)}`,
      { recordId },
    );
  }

  extensionRecordButtonRun(installationId: string, runId: string, signal?: AbortSignal) {
    return this.get<ExtensionRecordButtonRun>(
      `/v1/extensions/${encodeURIComponent(installationId)}/record-button-runs/${encodeURIComponent(runId)}`,
      {},
      signal,
    );
  }

  retryExtensionRun(id: string, runId: string, idempotencyKey: string) {
    return this.post<{ id: string; status: string }>(
      `/v1/extensions/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/retry`,
      undefined,
      undefined,
      idempotencyKey,
    );
  }
  upgradeExtension(
    id: string,
    input: {
      releaseDigest: string;
      rollback?: true;
      settings?: ExtensionInstallInput['settings'];
      secretRefs?: Record<string, string>;
    },
  ) {
    return this.post<ExtensionInstallation>(
      `/v1/extensions/${encodeURIComponent(id)}/upgrade`,
      input,
    );
  }
  updateExtensionBindings(
    id: string,
    input: {
      releaseDigest: string;
      revision: number;
      createPeople?: ExtensionManifest['createPeople'];
      changes: {
        binding: string;
        field?: string;
        action: 'skip' | 'existing' | 'create';
        id?: string;
      }[];
    },
  ) {
    return this.post<ExtensionInstallation>(
      `/v1/extensions/${encodeURIComponent(id)}/bindings`,
      input,
    );
  }
  reconnectExtension(
    id: string,
    connection: string,
    input: ExtensionConnectionInput & { expectedGeneration: number },
  ): Promise<{ id: string; state: 'connecting' }>;
  reconnectExtension(
    id: string,
    input: ExtensionInstallInput & { planDigest: string },
    idempotencyKey: string,
  ): Promise<ExtensionInstallation>;
  reconnectExtension(
    id: string,
    connectionOrInput: string | (ExtensionInstallInput & { planDigest: string }),
    inputOrKey: (ExtensionConnectionInput & { expectedGeneration: number }) | string,
  ) {
    if (typeof connectionOrInput === 'string' && typeof inputOrKey !== 'string')
      return this.post<{ id: string; state: 'connecting' }>(
        `/v1/extensions/${encodeURIComponent(id)}/connections/${encodeURIComponent(connectionOrInput)}/reconnect`,
        inputOrKey,
      );
    if (typeof connectionOrInput !== 'string' && typeof inputOrKey === 'string')
      return this.post<ExtensionInstallation>(
        `/v1/extensions/${encodeURIComponent(id)}/reconnect`,
        connectionOrInput,
        undefined,
        inputOrKey,
      );
    throw new TypeError('invalid reconnect arguments');
  }
  updateExtensionSettings(
    id: string,
    input: { expectedRevision: number; settings: ExtensionInstallInput['settings'] },
  ) {
    return this.send<ExtensionInstallation>(
      'PATCH',
      `/v1/extensions/${encodeURIComponent(id)}/settings`,
      input,
    );
  }
  enableExtension(id: string) {
    return this.post<ExtensionInstallation>(`/v1/extensions/${encodeURIComponent(id)}/enable`);
  }
  stageExtensionSecret(input: {
    registrationId: string;
    version: string;
    installationId?: string;
    name: string;
    value: string;
  }) {
    return this.post<{ pendingSecretId: string; installationId: string; expiresAt: string }>(
      '/v1/extensions/secrets',
      input,
    );
  }
  /**
   * The fill-only mapped write of a run whose function declares `mappedWrite`:
   * fills only mapped fields that have no value and were not cleared. A
   * `confidence` below the workspace's threshold holds the values for review
   * (agent actors only).
   */
  extensionMappedWrite(
    installationId: string,
    input: {
      recordId: string;
      binding: string;
      lookup?: string;
      expectedUpdatedAt?: string;
      values: Record<string, unknown>;
      observedAt?: string;
      confidence?: number;
    },
  ) {
    return this.post<{
      outcome: 'applied' | 'skipped';
      reason?: 'record_deleted' | 'record_merged' | 'lookup_changed' | 'nothing_to_fill';
      fields: Record<string, 'applied' | 'populated' | 'cleared' | 'pending_review'>;
    }>(`/v1/extensions/${encodeURIComponent(installationId)}/runtime/mapped-writes`, input);
  }
  /**
   * Queue child jobs and compare-and-set one KV value, all or nothing. A KV
   * value can't be JSON `null` (422 `invalid_input`): a missing key reads as
   * null, and KV has no delete.
   */
  extensionCheckpoint(
    id: string,
    input: {
      children: { functionId: string; input: unknown; dedupeKey: string }[];
      scanComplete?: { scanId: string; through: string };
      kv?: { key: string; expectedRevision: number | null; value: NonNullable<unknown> };
    },
  ) {
    return this.post<{ ids: string[]; revision?: number }>(
      `/v1/extensions/${encodeURIComponent(id)}/runtime/checkpoint`,
      input,
    );
  }
  extensionKv(id: string, key: string) {
    return this.get<{ value: unknown; revision: number } | null>(
      `/v1/extensions/${encodeURIComponent(id)}/runtime/kv/${encodeURIComponent(key)}`,
    );
  }
  extensionSecret(id: string, name: string) {
    return this.get<{ value: string; revision: number }>(
      `/v1/extensions/${encodeURIComponent(id)}/runtime/secrets/${encodeURIComponent(name)}`,
    );
  }
  /** Store provider-generated signing/refresh material with revision CAS; live runs only. */
  setExtensionSecret(
    id: string,
    name: string,
    input: { expectedRevision: number | null; value: string },
  ) {
    return this.request<{ revision: number }>(
      `/v1/extensions/${encodeURIComponent(id)}/runtime/secrets/${encodeURIComponent(name)}`,
      { method: 'PUT', body: JSON.stringify(input) },
    );
  }

  /** Reserve a durable callback before provider registration returns its signing material. Setup only. */
  prepareExtensionWebhook(id: string, input: { route: string }) {
    return this.post<{ bindingId: string; url: string }>(
      `/v1/extensions/${encodeURIComponent(id)}/runtime/webhooks/prepare`,
      input,
    );
  }
  retireExtensionWebhook(id: string, input: { route: string }) {
    return this.post<{ retired: number }>(
      `/v1/extensions/${encodeURIComponent(id)}/runtime/webhooks/retire`,
      input,
    );
  }
  /** Registered setup verifier only, after attesting its provider source account. */
  bindExtensionWebhook(
    id: string,
    input: { route: string; accountHint?: string; subscriptionId?: string },
  ) {
    return this.post<{ bindingId: string; url: string }>(
      `/v1/extensions/${encodeURIComponent(id)}/runtime/webhooks`,
      input,
    );
  }
  extensionWebhooks(id: string) {
    return this.get<{
      bindings: {
        bindingId: string;
        route: string;
        subscriptionId: string | null;
        active: boolean;
        state: 'pending' | 'active' | 'retired';
        url: string;
      }[];
    }>(`/v1/extensions/${encodeURIComponent(id)}/runtime/webhooks`);
  }
  extensionCredentials(id: string, signal?: AbortSignal) {
    return this.get<{ credentials: import('@retainer/extension').ExtensionCredential[] }>(
      `/v1/extensions/${encodeURIComponent(id)}/credentials`,
      {},
      signal,
    );
  }
  createExtensionKey(
    id: string,
    input: { expectedGeneration: number; scopes: ('read' | 'write')[] },
  ) {
    return this.post<{
      id: string;
      key: string;
      prefix: string;
      scopes: ('read' | 'write')[];
      generation: number;
      createdAt: string;
    }>(`/v1/extensions/${encodeURIComponent(id)}/keys`, input);
  }
  revokeExtensionCredential(id: string, credentialId: string) {
    return this.request<{ revoked: boolean }>(
      `/v1/extensions/${encodeURIComponent(id)}/credentials/${encodeURIComponent(credentialId)}`,
      { method: 'DELETE' },
    );
  }
  disableExtension(id: string) {
    return this.post<ExtensionInstallation>(`/v1/extensions/${encodeURIComponent(id)}/disable`);
  }
  cancelExtensionSuggestions(id: string, version?: string) {
    const query = version ? `?version=${encodeURIComponent(version)}` : '';
    return this.send<{ cancelled: boolean }>(
      'DELETE',
      `/v1/extensions/${encodeURIComponent(id)}/suggestions${query}`,
    );
  }
  configureExtension(id: string, version?: string) {
    return this.post<{ id: string }>(`/v1/extensions/${encodeURIComponent(id)}/configure`, {
      version,
    });
  }
  /** An installation's model use this calendar month (UTC). */
  extensionUsage(id: string, signal?: AbortSignal) {
    return this.get<{
      model: {
        month: string;
        requests: number;
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
      };
    }>(`/v1/extensions/${encodeURIComponent(id)}/usage`, undefined, signal);
  }
  extensionSuggestions(id: string, version?: string, signal?: AbortSignal) {
    return this.get<import('@retainer/extension').ExtensionSuggestions>(
      `/v1/extensions/${encodeURIComponent(id)}/suggestions`,
      { version },
      signal,
    );
  }
  saveExtensionSuggestions(
    id: string,
    input: {
      bindings?: import('@retainer/extension').ExtensionBindingChoices;
      bindingReasons?: Record<string, string>;
      settings?: Record<string, string | number | boolean>;
    },
  ) {
    return this.send<{ saved: boolean }>(
      'PUT',
      `/v1/extensions/${encodeURIComponent(id)}/runtime/suggestions`,
      input,
    );
  }
  uninstallExtension(id: string) {
    return this.post<ExtensionInstallation>(`/v1/extensions/${encodeURIComponent(id)}/uninstall`);
  }
  schemaChanges(options: PageOptions & { status?: string } = {}) {
    const { signal, ...params } = options;
    return this.get<{ changes: SchemaChange[]; total: number; nextCursor: string | null }>(
      '/v1/schema/changes',
      params,
      signal,
    );
  }
  schemaChange(id: string, signal?: AbortSignal) {
    return this.get<SchemaChange>(`/v1/schema/changes/${encodeURIComponent(id)}`, {}, signal);
  }
  /**
   * A change that existing records block comes back as 409 with the change
   * itself (`status: "failed"`, its `error` and the blocking `recordIds`),
   * so it is returned like any other outcome rather than thrown.
   */
  proposeSchemaChange(
    operations: SchemaOperation[],
    reason?: string,
    workspaceBindings?: WorkspaceBindingsInput,
  ) {
    return this.request<SchemaChangeResult>(
      '/v1/schema/changes',
      { method: 'POST', body: JSON.stringify({ operations, reason, workspaceBindings }) },
      isFailedChange,
    );
  }
  decideSchemaChange(id: string, decision: 'approve' | 'reject') {
    return this.request<SchemaChangeResult>(
      `/v1/schema/changes/${encodeURIComponent(id)}/${decision}`,
      { method: 'POST' },
      isFailedChange,
    );
  }

  // Jobs (jobs-contract.md §6).
  jobCapabilities(signal?: AbortSignal) {
    return this.get<JobCapabilities>('/v1/jobs/capabilities', {}, signal);
  }
  jobPlans({ signal, ...params }: PageOptions & { kind?: JobPlanKind } = {}) {
    return this.get<Page<JobPlan>>('/v1/job-plans', params, signal);
  }
  jobPlan(planId: string, signal?: AbortSignal) {
    return this.get<JobPlanDetail>(`/v1/job-plans/${encodeURIComponent(planId)}`, {}, signal);
  }
  jobPlanForEdit(planId: string, draftId?: string, signal?: AbortSignal) {
    return this.get<JobPlanAuthoring>(
      `/v1/job-plans/${encodeURIComponent(planId)}/authoring`,
      { draftId },
      signal,
    );
  }
  prepareJobDraft(input: JobAuthoringInput, idempotencyKey?: string) {
    return this.post<JobDraftReference>('/v1/job-drafts', input, undefined, idempotencyKey);
  }
  jobDraftStatus(draftId: string, signal?: AbortSignal) {
    return this.get<JobDraftStatus>(`/v1/job-drafts/${encodeURIComponent(draftId)}`, {}, signal);
  }
  jobDraftReview(draftId: string, signal?: AbortSignal) {
    return this.get<JobDraftReview>(
      `/v1/job-drafts/${encodeURIComponent(draftId)}/review`,
      {},
      signal,
    );
  }
  approveJobDraft(draftId: string) {
    return this.post<{ versionId: string }>(
      `/v1/job-drafts/${encodeURIComponent(draftId)}/approve`,
      {},
    );
  }
  activateJobDraftTrigger(draftId: string, index: number) {
    return this.post<{ triggerId: string }>(
      `/v1/job-drafts/${encodeURIComponent(draftId)}/triggers`,
      { index },
    );
  }
  createJobPlan(kind: JobPlanKind) {
    return this.post<JobPlan>('/v1/job-plans', { kind });
  }
  createJobPlanVersion(planId: string, input: JobPlanVersionInput) {
    return this.post<JobPlanVersion>(`/v1/job-plans/${encodeURIComponent(planId)}/versions`, input);
  }
  consentJobPlanVersion(planId: string, versionId: string, bindingDigest: string) {
    return this.post<JobPlanVersion>(
      `/v1/job-plans/${encodeURIComponent(planId)}/versions/${encodeURIComponent(versionId)}/consent`,
      { bindingDigest },
    );
  }
  withdrawJobPlanConsent(planId: string, versionId: string) {
    return this.send<void>(
      'DELETE',
      `/v1/job-plans/${encodeURIComponent(planId)}/versions/${encodeURIComponent(versionId)}/consent`,
    );
  }
  approveJobPlanVersion(planId: string, versionId: string, expectedActiveVersionId: string | null) {
    return this.post<JobPlanVersion>(
      `/v1/job-plans/${encodeURIComponent(planId)}/versions/${encodeURIComponent(versionId)}/approve`,
      { expectedActiveVersionId },
    );
  }
  archiveJobPlan(planId: string) {
    return this.post<Pick<JobPlan, 'id' | 'status'>>(
      `/v1/job-plans/${encodeURIComponent(planId)}/archive`,
      {},
    );
  }
  pauseJobPlan(planId: string, expectedVersionId: string) {
    return this.post<JobPlan>(`/v1/job-plans/${encodeURIComponent(planId)}/pause`, {
      expectedVersionId,
    });
  }
  resumeJobPlan(planId: string, expectedVersionId: string) {
    return this.post<JobPlan>(`/v1/job-plans/${encodeURIComponent(planId)}/resume`, {
      expectedVersionId,
    });
  }
  releaseHeldJobs(planId: string, input: JobHeldInput) {
    return this.post<JobHeldResult>(`/v1/job-plans/${encodeURIComponent(planId)}/held`, input);
  }
  runJobScheduleNow(planId: string, input: JobRunNowInput, idempotencyKey: string) {
    return this.post<JobStartReceipt>(
      `/v1/job-plans/${encodeURIComponent(planId)}/run-now`,
      input,
      undefined,
      idempotencyKey,
    );
  }
  withdrawJobPlanVersion(planId: string, versionId: string) {
    return this.post<JobPlanVersion>(
      `/v1/job-plans/${encodeURIComponent(planId)}/versions/${encodeURIComponent(versionId)}/withdraw`,
      {},
    );
  }
  createJobTrigger(planId: string, input: JobTriggerInput) {
    return this.post<JobTrigger>(`/v1/job-plans/${encodeURIComponent(planId)}/triggers`, input);
  }
  /** What a trigger's filter matches now, and how many jobs it would start. */
  previewJobTrigger(planId: string, source: JobTriggerSource) {
    return this.post<JobTriggerPreview>(
      `/v1/job-plans/${encodeURIComponent(planId)}/triggers/preview`,
      { source },
    );
  }
  jobPlanStats(planId: string, signal?: AbortSignal) {
    return this.get<JobPlanStats>(`/v1/job-plans/${encodeURIComponent(planId)}/stats`, {}, signal);
  }
  jobPlanSweeps(
    planId: string,
    params: { limit?: number; cursor?: string } = {},
    signal?: AbortSignal,
  ) {
    return this.get<Page<JobSweep>>(
      `/v1/job-plans/${encodeURIComponent(planId)}/sweeps`,
      params,
      signal,
    );
  }
  /** Stops every live job of a plan. */
  stopJobPlanJobs(planId: string, expectedVersionId: string) {
    return this.post<JobPlanJobsResult>(`/v1/job-plans/${encodeURIComponent(planId)}/jobs/stop`, {
      expectedVersionId,
    });
  }
  /** Puts every Stuck job of a plan back in line. */
  retryJobPlanJobs(planId: string, expectedVersionId: string) {
    return this.post<JobPlanJobsResult>(`/v1/job-plans/${encodeURIComponent(planId)}/jobs/retry`, {
      expectedVersionId,
    });
  }
  disableJobTrigger(planId: string, triggerId: string) {
    return this.send<void>(
      'DELETE',
      `/v1/job-plans/${encodeURIComponent(planId)}/triggers/${encodeURIComponent(triggerId)}`,
    );
  }
  jobRecordActions(objectTypeId: string, signal?: AbortSignal) {
    return this.get<{ items: JobRecordAction[] }>(
      '/v1/job-record-actions',
      { objectTypeId },
      signal,
    );
  }
  prepareJobBulkStart(planId: string, input: JobBulkPrepareInput, signal?: AbortSignal) {
    return this.post<PreparedJobBatch>(
      `/v1/job-plans/${encodeURIComponent(planId)}/jobs/bulk-prepare`,
      input,
      signal,
    );
  }
  startJobsBulk(planId: string, input: JobBulkStartInput, idempotencyKey: string) {
    return this.post<JobBulkStartReceipt>(
      `/v1/job-plans/${encodeURIComponent(planId)}/jobs/bulk-start`,
      input,
      undefined,
      idempotencyKey,
    );
  }
  startUnattendedBulkReview(planId: string, reviewId: string) {
    return this.post<JobBulkStartReceipt>(
      `/v1/job-plans/${encodeURIComponent(planId)}/jobs/bulk-reviews/${encodeURIComponent(reviewId)}/start`,
      {},
    );
  }
  stageJobBulkReview(planId: string, input: JobBulkPrepareInput) {
    return this.post<JobBulkReviewLink>(
      `/v1/job-plans/${encodeURIComponent(planId)}/jobs/bulk-reviews`,
      input,
    );
  }
  jobBulkReview(planId: string, reviewId: string, signal?: AbortSignal) {
    return this.get<JobBulkReview>(
      `/v1/job-plans/${encodeURIComponent(planId)}/jobs/bulk-reviews/${encodeURIComponent(reviewId)}`,
      {},
      signal,
    );
  }
  confirmJobBulkReview(planId: string, reviewId: string, approvalProof: string) {
    return this.post<JobBulkStartReceipt>(
      `/v1/job-plans/${encodeURIComponent(planId)}/jobs/bulk-reviews/${encodeURIComponent(reviewId)}/confirm`,
      { approvalProof },
    );
  }
  prepareJob(planId: string, input: JobPrepareInput, signal?: AbortSignal) {
    return this.post<PreparedJob>(
      `/v1/job-plans/${encodeURIComponent(planId)}/jobs/prepare`,
      input,
      signal,
    );
  }
  previewJob(planId: string, versionId: string, input: JobPreviewInput) {
    return this.post<JobPreviewReport>(
      `/v1/job-plans/${encodeURIComponent(planId)}/versions/${encodeURIComponent(versionId)}/preview`,
      input,
    );
  }
  jobPreview(planId: string, versionId: string, previewId: string, signal?: AbortSignal) {
    return this.get<JobPreviewReport>(
      `/v1/job-plans/${encodeURIComponent(planId)}/versions/${encodeURIComponent(versionId)}/preview/${encodeURIComponent(previewId)}`,
      {},
      signal,
    );
  }
  startJob(planId: string, input: JobStartInput, idempotencyKey: string) {
    return this.post<JobStartReceipt>(
      `/v1/job-plans/${encodeURIComponent(planId)}/jobs`,
      input,
      undefined,
      idempotencyKey,
    );
  }
  jobStartReceipt(planId: string, requestId: string, signal?: AbortSignal) {
    return this.get<JobStartReceipt | null>(
      `/v1/job-plans/${encodeURIComponent(planId)}/jobs/starts/${encodeURIComponent(requestId)}`,
      {},
      signal,
    );
  }
  jobs({
    signal,
    ...params
  }: PageOptions & {
    planId?: string;
    focusRecordId?: string;
    state?: JobState;
    planKind?: JobPlanKind;
    /** Only jobs that ended (true) or that are still live (false). */
    ended?: boolean;
    /** Only jobs whose plan the caller can no longer see, such as an archived plan's. */
    planHidden?: boolean;
  } = {}) {
    return this.get<Page<JobView>>('/v1/jobs', params, signal);
  }
  job(jobId: string, signal?: AbortSignal) {
    return this.get<JobDetail>(`/v1/jobs/${encodeURIComponent(jobId)}`, {}, signal);
  }
  jobRuns(jobId: string, { signal, ...params }: PageOptions = {}) {
    return this.get<Page<JobRunView>>(`/v1/jobs/${encodeURIComponent(jobId)}/runs`, params, signal);
  }
  jobActions(jobId: string, { signal, ...params }: PageOptions = {}) {
    return this.get<Page<JobActionView>>(
      `/v1/jobs/${encodeURIComponent(jobId)}/actions`,
      params,
      signal,
    );
  }
  deliverToJob(jobId: string, text: string, idempotencyKey: string) {
    return this.post<{ receiptId: string }>(
      `/v1/jobs/${encodeURIComponent(jobId)}/deliveries`,
      { text },
      undefined,
      idempotencyKey,
    );
  }
  stopJob(jobId: string) {
    return this.post<JobDetail>(`/v1/jobs/${encodeURIComponent(jobId)}/stop`, {});
  }
  retryJob(jobId: string) {
    return this.post<JobDetail>(`/v1/jobs/${encodeURIComponent(jobId)}/retry`, {});
  }
  retryJobAction(
    jobId: string,
    actionId: string,
    input: JobRetryActionInput,
    idempotencyKey: string,
  ) {
    return this.post<{ actionId: string }>(
      `/v1/jobs/${encodeURIComponent(jobId)}/actions/${encodeURIComponent(actionId)}/retry`,
      input,
      undefined,
      idempotencyKey,
    );
  }

  // Routines (routines spec §5, §6).
  routineCapabilities(signal?: AbortSignal) {
    return this.get<RoutineCapabilities>('/v1/routines/capabilities', {}, signal);
  }
  /** Checks a routine; `wait` seconds for the sandbox's type-check before answering with a job. */
  validateRoutine(input: { manifest: unknown; code: string }, wait = 15) {
    return this.post<RoutineCheckResult>(`/v1/routines/validate?wait=${wait}`, input);
  }
  previewRoutine(
    input: ({ manifest: unknown; code: string } | { sourceId: string }) & {
      sampleInput?: EnrollmentInput;
    },
  ) {
    return this.post<{
      valid: boolean;
      problems: RoutineProblem[];
      sourceId?: string;
      /** Null when nothing matched recently: there is nothing to dry-run or poll. */
      previewId?: string | null;
      /** Eligible records after the condition, or one run for a schedule without an object. */
      matched?: number;
      done?: boolean;
    }>('/v1/routines/preview', input);
  }
  routinePreview(previewId: string, signal?: AbortSignal) {
    return this.get<RoutinePreview>(
      `/v1/routines/previews/${encodeURIComponent(previewId)}`,
      {},
      signal,
    );
  }
  routineJob(jobId: string, signal?: AbortSignal) {
    return this.get<RoutineRunView & Partial<RoutineCheckResult>>(
      `/v1/routines/jobs/${encodeURIComponent(jobId)}`,
      {},
      signal,
    );
  }
  /** What a chat's routine draft card shows (routines-in-chat spec §4.1). It only reads. */
  routineDraft(
    sourceId: string,
    options: { preview?: string | null; routine?: string } = {},
    signal?: AbortSignal,
  ) {
    return this.get<RoutineDraft>(
      `/v1/routines/drafts/${encodeURIComponent(sourceId)}`,
      { preview: options.preview ?? undefined, routine: options.routine },
      signal,
    );
  }
  proposeRoutine(
    input: ({ manifest: unknown; code: string } | { sourceId: string }) & {
      name: string;
      description: string;
      summary: string;
      report: RoutineReport;
      routineId?: string;
      /** The builder's flow chart of the code, kept with the version. */
      flow?: RoutineFlowStep[];
    },
    build?: BuildContext,
  ) {
    return this.post<{ routineId: string; versionId: string; number: number }>('/v1/routines', {
      ...input,
      build,
    });
  }
  routines(signal?: AbortSignal) {
    return this.get<{ timeZone: string; routines: RoutineView[] }>('/v1/routines', {}, signal);
  }
  /** Opens a chat with the workspace agent (docs/specs/agent.md §6.1). */
  dashboards(chatId?: string, signal?: AbortSignal) {
    return this.get<{ dashboards: DashboardSummary[] }>('/v1/dashboards', { chatId }, signal);
  }
  dashboard(id: string, signal?: AbortSignal) {
    return this.get<SavedDashboard>(`/v1/dashboards/${encodeURIComponent(id)}`, {}, signal);
  }
  createDashboard(input: CreateDashboard, build?: BuildContext) {
    return this.post<SavedDashboard>('/v1/dashboards', { ...input, build });
  }
  updateDashboard(id: string, input: UpdateDashboard, build?: BuildContext) {
    return this.send<SavedDashboard>('PATCH', `/v1/dashboards/${encodeURIComponent(id)}`, {
      ...input,
      build,
    });
  }
  deleteDashboard(id: string) {
    return this.send<void>('DELETE', `/v1/dashboards/${encodeURIComponent(id)}`);
  }

  createAgentChat(signal?: AbortSignal, client?: 'web' | 'cli') {
    return this.post<AgentChat>('/v1/agent/chats', { client }, signal);
  }
  /** The person's chats with the workspace agent. */
  agentChats(signal?: AbortSignal) {
    return this.get<{ chats: AgentChat[] }>('/v1/agent/chats', {}, signal);
  }
  /** A chat and its messages, as AI SDK UI messages. */
  agentChat(id: string, signal?: AbortSignal) {
    return this.get<AgentChatDetail>(`/v1/agent/chats/${encodeURIComponent(id)}`, {}, signal);
  }
  /** A short stream token and the URL to send the chat's next message to. */
  agentChatToken(id: string, signal?: AbortSignal) {
    return this.post<AgentStreamToken>(
      `/v1/agent/chats/${encodeURIComponent(id)}/token`,
      {},
      signal,
    );
  }
  /** Stops the chat's running turn. */
  cancelAgentChat(id: string, signal?: AbortSignal) {
    return this.post<{ cancelled: boolean }>(
      `/v1/agent/chats/${encodeURIComponent(id)}/cancel`,
      {},
      signal,
    );
  }
  deleteAgentChat(id: string, signal?: AbortSignal) {
    return this.send<void>(
      'DELETE',
      `/v1/agent/chats/${encodeURIComponent(id)}`,
      undefined,
      signal,
    );
  }
  routine(id: string, signal?: AbortSignal) {
    return this.get<RoutineDetail>(`/v1/routines/${encodeURIComponent(id)}`, {}, signal);
  }
  routineRun(id: string, runId: string, signal?: AbortSignal) {
    return this.get<RoutineRunView>(
      `/v1/routines/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}`,
      {},
      signal,
    );
  }
  /** The agent tasks a run started, with their saved messages (agent spec §5.3). */
  routineRunAgentTasks(id: string, runId: string, signal?: AbortSignal) {
    return this.get<{ tasks: RoutineRunAgentTask[] }>(
      `/v1/routines/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/agent-tasks`,
      {},
      signal,
    );
  }
  decideRoutineVersion(id: string, versionId: string, decision: 'approve' | 'reject') {
    return this.post<{
      routineId: string;
      versionId: string;
      state?: string;
      status?: string;
      discardedRuns?: number;
    }>(
      `/v1/routines/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}/${decision}`,
      {},
    );
  }
  /** Runs a version once for real, on one record, as the admin who asks. */
  testRoutine(id: string, versionId: string, recordId: string | null) {
    return this.post<{ runId: string }>(
      `/v1/routines/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}/test`,
      { recordId },
    );
  }
  setRoutineState(id: string, action: 'pause' | 'resume' | 'archive') {
    return this.post<{ routineId: string; status: RoutineView['status'] }>(
      `/v1/routines/${encodeURIComponent(id)}/${action}`,
      {},
    );
  }
  releaseHeldRuns(id: string, action: 'run' | 'discard') {
    return this.post<{ routineId: string; queued?: number; discarded?: number }>(
      `/v1/routines/${encodeURIComponent(id)}/held`,
      {
        action,
      },
    );
  }
  /** Runs an active schedule routine's tick now; its regular schedule is unchanged. */
  runRoutineNow(id: string) {
    return this.post<{ routineId: string; queued: number; held?: number; matched?: number }>(
      `/v1/routines/${encodeURIComponent(id)}/run-now`,
      {},
    );
  }
  prepareRoutineRun(routineId: string, recordIds: string[]) {
    return this.post<PreparedManualAction>('/v1/routine-actions', {
      kind: 'run',
      routineId,
      recordIds,
    });
  }
  prepareEnrollment(routineId: string, recordIds: string[], input: EnrollmentInput) {
    return this.post<PreparedEnrollmentAction>('/v1/routine-actions', {
      kind: 'enrollment',
      routineId,
      recordIds,
      input,
    });
  }
  routineAction(actionId: string, signal?: AbortSignal) {
    return this.get<RoutineActionReview>(
      `/v1/routine-actions/${encodeURIComponent(actionId)}`,
      {},
      signal,
    );
  }
  confirmRoutineAction(actionId: string) {
    return this.post<RoutineActionReceipt>(
      `/v1/routine-actions/${encodeURIComponent(actionId)}/confirm`,
      {},
    );
  }
  runRoutine(
    id: string,
    recordIds: string[],
    reviewed?: { expectedVersionId: string; actionId: string },
  ) {
    return this.post<{ runs: string[] }>(
      `/v1/routines/${encodeURIComponent(id)}/run`,
      {
        recordIds,
        expectedVersionId: reviewed?.expectedVersionId,
      },
      undefined,
      reviewed?.actionId,
    );
  }
  startEnrollment(
    routineId: string,
    input: { recordIds: string[]; input: EnrollmentInput; expectedVersionId?: string },
    actionId?: string,
  ) {
    return this.post<{ enrollments: string[] }>(
      `/v1/routines/${encodeURIComponent(routineId)}/enrollments`,
      input,
      undefined,
      actionId,
    );
  }
  enrollmentStartReceipt(actionId: string, signal?: AbortSignal) {
    return this.get<{ started: boolean }>(
      `/v1/enrollments/starts/${encodeURIComponent(actionId)}`,
      {},
      signal,
    );
  }
  routineEnrollments(routineId: string, signal?: AbortSignal) {
    return this.get<{ enrollments: EnrollmentView[] }>(
      `/v1/routines/${encodeURIComponent(routineId)}/enrollments`,
      {},
      signal,
    );
  }
  recordEnrollments(recordId: string, signal?: AbortSignal) {
    return this.get<{ enrollments: EnrollmentView[] }>(
      '/v1/enrollments',
      { record: recordId },
      signal,
    );
  }
  enrollment(id: string, signal?: AbortSignal) {
    return this.get<EnrollmentDetail>(`/v1/enrollments/${encodeURIComponent(id)}`, {}, signal);
  }
  stopEnrollment(id: string) {
    return this.post<EnrollmentDetail>(`/v1/enrollments/${encodeURIComponent(id)}/stop`, {});
  }
  answerAgentQuestion(id: string, answer: { text?: string; option?: string }) {
    return this.post<{ id: string; status: 'answered' }>(
      `/v1/review/requests/${encodeURIComponent(id)}/answer`,
      answer,
    );
  }
  routineButtons(object: string, signal?: AbortSignal) {
    return this.get<{ buttons: RoutineButton[] }>('/v1/routines/buttons', { object }, signal);
  }
  extensionAiConsent(signal?: AbortSignal) {
    return this.get<{ enabled: boolean | null }>('/v1/workspace/extension-ai', {}, signal);
  }
  setExtensionAiConsent(enabled: boolean) {
    return this.send<{ enabled: boolean }>('PUT', '/v1/workspace/extension-ai', { enabled });
  }
  workspaceTimeZone(signal?: AbortSignal) {
    return this.get<{ timeZone: string }>('/v1/workspace/time-zone', {}, signal);
  }
  setTimeZone(timeZone: string) {
    return this.send<{ timeZone: string }>('PUT', '/v1/workspace/time-zone', { timeZone });
  }
}

export type AgentChat = {
  client?: 'whatsapp';
  id: string;
  title: string | null;
  createdAt: string;
  lastActiveAt?: string;
  status?: string;
};
export type AgentChatDetail = {
  preparedBuilds?: boolean;
  id: string;
  title: string | null;
  running: boolean;
  /**
   * The last turn was stopped and the runtime hasn't finished stopping: a step it
   * was on may still be saved, so read the chat again shortly.
   */
  stopping?: boolean;
  /** Oldest first; each turn that didn't complete ends with a `data-turn-end` part. */
  messages: Array<{ id: string; role: string; parts: Array<Record<string, unknown>> }>;
};
export type AgentStreamToken = { token: string; expiresAt: string; streamUrl: string };
export type CliApprovalRequest = { id: string; url: string; expiresAt: string };
export type CliApproval = {
  mode?: 'present' | 'unattended';
  id: string;
  kind: 'elevation' | 'action';
  status: 'pending' | 'approved' | 'denied' | 'used' | 'ended' | 'expired';
  expiresAt: string;
  resultId: string | null;
  workspaceId?: string;
  organizationId?: string;
  targetName: string;
};
export type CliWorkspace = { id: string; slug: string; name: string; role: WorkspaceRole };
export type CliOrganization = {
  id: string;
  name: string;
  role: OrganizationRole;
  workspaces: CliWorkspace[];
};
export type CliAccount = {
  user: { id: string; email: string; name: string };
  organizations: CliOrganization[];
  elevations: CliApproval[];
};
type Member = {
  userId: string;
  email: string;
  name: string;
  role: OrganizationRole | WorkspaceRole;
};
type Connection = { id: string; workspace: Pick<CliWorkspace, 'id' | 'slug' | 'name'> | null };
const ws = (id: string) => `/account/workspaces/${encodeURIComponent(id)}`;
const org = (id: string) => `/account/organizations/${encodeURIComponent(id)}`;
const approval = (id: string) => `/account/cli/approvals/${encodeURIComponent(id)}`;

export class RetainerAccountClient extends RetainerClient {
  account() {
    return this.get<CliAccount>('/account');
  }
  organization(id: string) {
    return this.get<CliOrganization & { members: Member[] }>(org(id));
  }
  invitations(id: string) {
    return this.get<{ invitations: unknown[] }>(`${org(id)}/invitations`);
  }
  invite(
    id: string,
    input: { email: string; role: string; workspaces: { workspaceId: string; role: string }[] },
  ) {
    return this.send<{ id: string; link: string; expiresAt: string }>(
      'POST',
      `${org(id)}/invitations`,
      input,
    );
  }
  revokeInvitation(id: string, invitationId: string) {
    return this.send<void>('DELETE', `${org(id)}/invitations/${encodeURIComponent(invitationId)}`);
  }
  members(id: string) {
    return this.get<{ members: Member[] }>(`${ws(id)}/members`);
  }
  setMemberRole(
    target: { workspaceId: string } | { organizationId: string },
    userId: string,
    role: string,
  ) {
    const workspace = 'workspaceId' in target;
    return this.send<void>(
      workspace ? 'PUT' : 'PATCH',
      `${workspace ? ws(target.workspaceId) : org(target.organizationId)}/members/${encodeURIComponent(userId)}`,
      { role },
    );
  }
  removeMember(target: { workspaceId: string } | { organizationId: string }, userId: string) {
    return this.send<void>(
      'DELETE',
      `${'workspaceId' in target ? ws(target.workspaceId) : org(target.organizationId)}/members/${encodeURIComponent(userId)}`,
    );
  }
  createWorkspace(input: { name: string; organizationId: string; template?: string }) {
    return this.send<{ workspace: CliWorkspace }>('POST', '/account/workspaces', input);
  }
  renameWorkspace(id: string, name: string) {
    return this.send<CliWorkspace>('PATCH', ws(id), { name });
  }
  deleteWorkspace(id: string, name: string) {
    return this.send<{ id: string; purgeAfter: string }>('DELETE', ws(id), { name });
  }
  keys(id: string) {
    return this.get<{ keys: unknown[] }>(`${ws(id)}/keys`);
  }
  createKey(id: string, name: string, access: string) {
    return this.send<{ id: string; key: string }>('POST', `${ws(id)}/keys`, { name, access });
  }
  revokeKey(id: string, keyId: string) {
    return this.send<void>('DELETE', `${ws(id)}/keys/${encodeURIComponent(keyId)}`);
  }
  connections(id?: string) {
    return this.get<{ connections: Connection[] }>(
      id ? `${ws(id)}/connections` : '/account/connections',
    );
  }
  disconnect(id: string, workspaceId?: string) {
    return this.send<void>(
      'DELETE',
      `${workspaceId ? ws(workspaceId) : '/account'}/connections/${encodeURIComponent(id)}`,
    );
  }
  remoteLink(
    screen: { screen: string; target: string; version?: string; review?: string; merged?: string },
    reason: string,
  ) {
    return this.send<{ url: string }>('POST', '/account/cli/remote-links', { screen, reason });
  }
  requestAction(
    operation: 'archive job plan' | 'archive routine' | 'enable extension',
    id: string,
  ) {
    return this.send<CliApprovalRequest>('POST', '/account/cli/actions', { operation, id });
  }
  startElevation(input: {
    unattended?: boolean;
    workspaceId?: string;
    organizationId?: string;
    minutes?: number;
    reason?: string;
  }) {
    return this.send<CliApprovalRequest>('POST', '/account/cli/approvals', input);
  }
  approval(id: string) {
    return this.get<CliApproval>(approval(id));
  }
  endElevation(id: string) {
    return this.send<void>('POST', `${approval(id)}/end`);
  }
  logout() {
    return this.send<void>('DELETE', '/account/cli/login');
  }
}
