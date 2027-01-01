import type {
  AgentCapabilities,
  AgentChanges,
  AgentConversation,
  AgentConversationDetail,
  AgentConversationFilter,
  AgentDetail,
  AgentFilter,
  AgentMessageInput,
  AgentPage,
  AgentState,
  AgentSummary,
  AgentTestReceipt,
  AgentTriggerActivity,
  AgentUpdate,
  AgentVersionDetail,
  AgentVersionSaved,
  AgentVersionSummary,
  AnswerQuestionInput,
  AssignmentAction,
  AssignmentDetail,
  AssignmentFilter,
  AssignmentReceipt,
  AssignmentRun,
  AssignmentSummary,
  AutomationCapabilities,
  AutomationChangeDecision,
  AutomationChangeInput,
  AutomationChangeReceipt,
  AutomationDetail,
  AutomationPrepareInput,
  AutomationPreviewInput,
  AutomationPreviewResult,
  AutomationRef,
  AutomationSetupDecision,
  AutomationStatus,
  AutomationVoiceTest,
  CreateAgentInput,
  ResolveActionInput,
  SaveAgentVersionInput,
  StartAssignmentInput,
  TestAgentInput,
  Undone,
} from '@retainer/shared';

export type {
  AgentChange,
  AgentChanges,
  AutomationCapabilities,
  AutomationChangeDecision,
  AutomationChangeImpact,
  AutomationChangeInput,
  AutomationChangeReceipt,
  AutomationChangeReview,
  AutomationDetail,
  AutomationPrepareInput,
  AutomationPreviewInput,
  AutomationPreviewResult,
  AutomationRef,
  AutomationSetupDecision,
  AutomationStatus,
  AutomationVoiceTest,
  JobPlanVersionInput,
  JobTriggerInput,
  Undone,
} from '@retainer/shared';

import type {
  CreatePageInput,
  DeletedPage,
  DeletedPageSubmission,
  PageDetail,
  PageLink,
  PagePreview,
  PageSubmission,
  PageSubmissionDetail,
  PageSummary,
  PagesPage,
  PreviewPageInput,
  PublishedPage,
  SavedPage,
  SharedPage,
  SharePageInput,
  UpdatePageInput,
} from '@retainer/shared';

export type {
  CreatePageInput,
  DeletedPage,
  DeletedPageSubmission,
  PageAnswer,
  PageDeletion,
  PageDetail,
  PageLink,
  PageLinkStatus,
  PagePreview,
  PageRecord,
  PageSource,
  PageState,
  PageSubmission,
  PageSubmissionDetail,
  PageSummary,
  PagesPage,
  PageVersion,
  PreviewPageInput,
  PublishedPage,
  SavedPage,
  SharedPage,
  SharePageInput,
  UpdatePageInput,
} from '@retainer/shared';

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
  MemberCalendarSources,
  OrganizationRole,
  SavedDashboard,
  SavedItemDeleted,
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
  AssignedList,
  AttachedEventPage,
  AutomationChannel,
  AutomationConversations,
  AutomationFilter,
  AutomationOverview,
  AutomationPage,
  AutomationWorkspaceView,
  BulkDeleteImpact,
  CommentPage,
  ContextInput,
  ContextPack,
  CreateViewInput,
  CustomerDisclosure,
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
  InboxAddressCheck,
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
  MemberAssignments,
  MemberPage,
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
  RecordActivityKind,
  RecordActivityPage,
  RecordPage,
  RetractEventResult,
  ReviewCollection,
  ReviewQueue,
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
  VoiceAgentMembers,
  VoiceLineInput,
  VoiceLineResult,
  VoiceNumber,
  VoicePublicationReview,
  WhatsAppChatDetail,
  WhatsAppChatFilters,
  WhatsAppChatPage,
  WhatsAppPageState,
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
/** A capability probe established that this server cannot provide a feature. */
export class RetainerUnsupportedFeatureError extends Error {
  readonly code = 'unsupported_feature';
  constructor(readonly feature: string) {
    super(
      `This Retainer server does not support ${feature}. Upgrade the server or connect to a server that supports it.`,
    );
    this.name = 'RetainerUnsupportedFeatureError';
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
export type RecordActionInput = { kind: 'merge'; recordId: string; mergedId: string };
type ReviewedRecord = { id: string; label: string | null; updatedAt: string };
export type RecordActionPreview = {
  kind: 'merge';
  record: ReviewedRecord;
  merged: ReviewedRecord;
  impact: { relations: number; events: number; facts: number };
  previewUrl?: string;
  previewPath: string;
};
export type ConfirmRecordActionInput = RecordActionInput & {
  keptUpdatedAt: string;
  mergedUpdatedAt: string;
};

type Participant = { handle?: string; recordId?: string; role?: string };
const isFailedChange = (body: unknown) =>
  typeof body === 'object' && body !== null && (body as { status?: unknown }).status === 'failed';
/** Correlates a successful keep with a draft rendered in this chat. */
export type BuildContext = { chatId: string; draftKey: string };

export type FeatureBuildKind = 'dashboard' | 'view' | 'voice_agent';
export type { CustomerDisclosure, VoicePublicationReview };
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
export type VoiceAgentDetail = VoiceAgentMembers & {
  agent: VoiceAgentItem;
  /** Conversations with customers, without tests: all of them, and the last 30 days'. */
  calls: { total: number; last30Days: number };
  /** What the live version can do and where, with the reason when it cannot. */
  capabilities: import('@retainer/shared').AgentCapability[];
  phoneNumbers: string[];
  /** The numbers among phoneNumbers that also take WhatsApp messages and calls. */
  whatsappNumbers: string[];
  webLinks: CustomerWebLink[];
  /** Whether this deployment can serve web links (a voice runtime and Turnstile). */
  webLinksAvailable: boolean;
  versions: Array<{
    id: string;
    created_at?: string;
    published_by?: Actor;
    note?: string | null;
    definition: import('@retainer/shared').VoiceAgentDefinition;
  }>;
  proposals: Array<{
    id: string;
    base_version_id?: string | null;
    automationRequestId?: string;
    definition: import('@retainer/shared').VoiceAgentDefinition;
    review?: VoicePublicationReview;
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
      | 'no_answer'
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
  status: 'reply_ready' | 'no_answer' | 'failed' | 'uncertain';
  text?: string;
  /** With `no_answer`: why the message needed none. */
  reason?: string;
  actions: Array<{ name: string; result: import('@retainer/shared').CustomerActionResult }>;
};
export type FeatureBuildAction =
  'pin' | 'save_view' | 'update' | 'save_as_new' | 'propose' | 'publish' | 'request_access';
export type FeatureBuildReceipt = {
  draftId: string;
  action: FeatureBuildAction;
  savedId?: string;
  revision?: string;
  /** Takes the save back, for a view or dashboard. */
  undo?: { id: string };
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
      };
    };
export type VoicePublication =
  { state: 'awaiting_publication' | 'changed' } | { state: 'published'; versionId: string };
export type BuildStatus =
  | { status: 'pending' | 'expired' }
  | { status: 'kept'; receipt: FeatureBuildReceipt; voicePublication?: VoicePublication };

export type FeatureBuildReview = {
  feature: FeatureBuildKind;
  draftId: string;
  title: string;
  expiresAt: string;
  automationRequestId?: string;
  status: 'pending' | 'kept' | 'expired';
  receipt?: FeatureBuildReceipt;
  voicePublication?: VoicePublication;
  separatePublication?: true;
  publicationReview?: VoicePublicationReview;
  target?: { name?: string; visibility?: 'workspace' | 'private'; stale: boolean } | null;
  actions?: FeatureBuildAction[];
  problems?: FeatureBuildProblem[];
  warnings?: FeatureBuildProblem[];
  program?: string;
  voiceAgent?: import('@retainer/shared').VoiceAgentDefinition;
  disclosure?: CustomerDisclosure;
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
  JobStartAt,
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
    return this.get<{
      calendar: string;
      sourceItemId: string;
      generation: number;
      familyEmails?: string[];
    }>(`/v1/extensions/calendar/entries/${encodeURIComponent(entry)}/copy`, { includeCancelled });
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
  /** The workspace's schema, or only the `objects` named (singular API names). */
  schema(signal?: AbortSignal, { objects }: { objects?: string[] } = {}) {
    return this.get<SchemaDescription>('/v1/schema', { objects: objects?.join(',') }, signal);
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
    include: string[] = ['provenance', 'relationReferences', 'memberReferences'],
    signal?: AbortSignal,
  ) {
    return this.get<PresentedRecord>(
      `/v1/records/${encodeURIComponent(id)}`,
      { include: include.join(',') },
      signal,
    );
  }
  /**
   * Who a member field can hold, by name; `former` lists the people who left
   * and still hold records, optionally only of one `object`.
   */
  members(
    options: PageOptions & { search?: string; former?: boolean; object?: string } = {},
  ): Promise<MemberPage> {
    const { signal, ...query } = options;
    return this.get<MemberPage>('/v1/members', query, signal);
  }
  /** How many live records each member field assigns to someone. */
  memberAssignments(id: string, signal?: AbortSignal) {
    return this.get<MemberAssignments>(
      `/v1/members/${encodeURIComponent(id)}/assignments`,
      {},
      signal,
    );
  }
  /** What others assigned to the person this credential works for in the last 14 days. */
  assigned(signal?: AbortSignal) {
    return this.get<AssignedList>('/v1/assigned', {}, signal);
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
    return this.post<MergeResult>('/v1/record-actions/confirm', input);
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
  automationAccessRequests(signal?: AbortSignal) {
    return this.get<{ items: import('@retainer/shared').AutomationAccessRequest[] }>(
      '/v1/automations/access-requests',
      {},
      signal,
    );
  }
  listAutomations({
    signal,
    ...params
  }: PageOptions & { filter?: AutomationFilter; view?: AutomationWorkspaceView; q?: string } = {}) {
    return this.get<AutomationPage>('/v1/automations', params, signal);
  }
  getAutomation(
    { kind, id }: AutomationRef,
    { signal, ...params }: PageOptions & { historyCursor?: string | undefined } = {},
  ): Promise<AutomationDetail> {
    return this.get<AutomationDetail>(
      `/v1/automations/${kind}/${encodeURIComponent(id)}`,
      params,
      signal,
    );
  }
  /** One automation whole, by the ID of its voice agent or its plan. */
  automationOverview(id: string, signal?: AbortSignal) {
    return this.get<AutomationOverview>(`/v1/automations/${encodeURIComponent(id)}`, {}, signal);
  }
  /** Its emails, WhatsApp and calls in one list, newest first. */
  automationConversations(
    id: string,
    { signal, ...params }: PageOptions & { channel?: AutomationChannel | undefined } = {},
  ) {
    return this.get<AutomationConversations>(
      `/v1/automations/${encodeURIComponent(id)}/conversations`,
      params,
      signal,
    );
  }
  async automationCapabilities(signal?: AbortSignal) {
    const path = '/v1/automations/capabilities';
    try {
      return await this.get<AutomationCapabilities>(path, {}, signal);
    } catch (error) {
      // Older servers lack this route in both the API and CLI admission
      // list. These exact responses to the capability probe establish that
      // the current client cannot use the feature.
      if (
        error instanceof RetainerApiError &&
        ((error.status === 404 &&
          error.code === 'not_found' &&
          error.message === `no route for GET ${path}`) ||
          (this.options.accessToken &&
            error.status === 403 &&
            error.code === 'forbidden' &&
            error.message === 'The Retainer CLI cannot call this route.'))
      )
        throw new RetainerUnsupportedFeatureError('automation authoring');
      throw error;
    }
  }
  async prepareAutomation(
    input: AutomationPrepareInput,
    signal?: AbortSignal,
  ): Promise<AutomationStatus> {
    const capabilities = await this.automationCapabilities(signal);
    if (capabilities?.authoring?.available === false)
      throw new RetainerUnsupportedFeatureError('automation authoring');
    if (capabilities?.authoring?.available !== true)
      throw new RetainerApiError(
        502,
        'invalid_response',
        'Retainer returned an unexpected automation capability response.',
      );
    return this.post<AutomationStatus>('/v1/automations/prepare', input, signal);
  }
  requestAutomationChange(
    input: AutomationChangeInput,
    signal?: AbortSignal,
  ): Promise<AutomationStatus> {
    return this.post<AutomationStatus>('/v1/automations/changes', input, signal);
  }

  /** Applies an exact review using a signed-in browser session. */
  decideAutomationChange(
    id: string,
    input: AutomationChangeDecision,
    signal?: AbortSignal,
  ): Promise<AutomationChangeReceipt> {
    return this.post<AutomationChangeReceipt>(
      `/v1/automations/requests/${encodeURIComponent(id)}/decision`,
      input,
      signal,
    );
  }

  decideAutomationSetup(
    id: string,
    input: AutomationSetupDecision,
    signal?: AbortSignal,
  ): Promise<AutomationStatus> {
    return this.post<AutomationStatus>(
      `/v1/automations/requests/${encodeURIComponent(id)}/setup-decision`,
      input,
      signal,
    );
  }

  /** What this person's agents did for them in the last seven days. */
  agentChanges(signal?: AbortSignal) {
    return this.get<AgentChanges>('/v1/automations/agent-changes', {}, signal);
  }
  /** Undoes a change to a view, dashboard or automation, with `undo.id` from its result. */
  undo(id: string, signal?: AbortSignal) {
    return this.post<Undone>(`/v1/undo/${encodeURIComponent(id)}`, {}, signal);
  }

  getAutomationStatus(id: string, signal?: AbortSignal): Promise<AutomationStatus> {
    return this.get<AutomationStatus>(
      `/v1/automations/requests/${encodeURIComponent(id)}/status`,
      {},
      signal,
    );
  }
  previewAutomation(id: string, input: AutomationPreviewInput, signal?: AbortSignal) {
    return this.post<AutomationPreviewResult>(
      `/v1/automations/requests/${encodeURIComponent(id)}/preview`,
      input,
      signal,
    );
  }
  /** Tries a voice agent draft with what a caller would say, before anything is prepared. */
  testAutomationVoice(input: AutomationVoiceTest, signal?: AbortSignal) {
    return this.post<AutomationPreviewResult>('/v1/automations/voice-test', input, signal);
  }
  /** The workspace's phone numbers, and who answers each. */
  voiceNumbers(signal?: AbortSignal) {
    return this.get<{ numbers: VoiceNumber[] }>('/v1/voice-numbers', {}, signal);
  }
  /** Whether members can read the workspace's WhatsApp chats, and on which numbers. */
  whatsAppPage(signal?: AbortSignal) {
    return this.get<WhatsAppPageState>('/v1/whatsapp-chats/page', {}, signal);
  }
  /** Lets everyone in the workspace read its WhatsApp chats, or stops it. Only an Admin can. */
  setWhatsAppPage(on: boolean) {
    return this.send<WhatsAppPageState>('PUT', '/v1/whatsapp-chats/page', { on });
  }
  /** Chats on the workspace's WhatsApp numbers, newest first. */
  whatsAppChats({ signal, ...params }: WhatsAppChatFilters & PageOptions = {}) {
    return this.get<WhatsAppChatPage>('/v1/whatsapp-chats', params, signal);
  }
  /** One chat and its messages, newest first. `cursor` continues to older ones. */
  whatsAppChat(id: string, { signal, ...params }: PageOptions = {}) {
    return this.get<WhatsAppChatDetail>(
      `/v1/whatsapp-chats/${encodeURIComponent(id)}`,
      params,
      signal,
    );
  }
  /** Chooses who answers a number, or adds or removes a web link. Send `undo` back to reverse it. */
  setVoiceLine(line: VoiceLineInput, signal?: AbortSignal) {
    return this.send<VoiceLineResult>('PUT', '/v1/voice-lines', line, signal);
  }
  voiceUsedBy(id: string, { signal, ...params }: PageOptions = {}) {
    return this.get<AutomationPage>(
      `/v1/voice-agents/${encodeURIComponent(id)}/used-by`,
      params,
      signal,
    );
  }
  voiceAgents(signal?: AbortSignal) {
    return this.get<VoiceAgentList>('/v1/voice-agents', {}, signal);
  }
  voiceAgent(id: string, signal?: AbortSignal) {
    return this.get<VoiceAgentDetail>(`/v1/voice-agents/${encodeURIComponent(id)}`, {}, signal);
  }
  publishVoiceAgent(id: string, proposalId: string, allowAccess?: string, reviewImpact?: string) {
    return this.post<{ versionId: string }>(`/v1/voice-agents/${encodeURIComponent(id)}/publish`, {
      proposalId,
      allowAccess,
      reviewImpact,
    });
  }
  decideVoiceAccess(
    id: string,
    proposalId: string,
    action: 'request' | 'allow' | 'decline',
    digest?: string,
  ) {
    return this.post(`/v1/voice-agents/${encodeURIComponent(id)}/access`, {
      proposalId,
      action,
      digest,
    });
  }
  restoreVoiceVersion(id: string, versionId: string, baseVersionId: string) {
    return this.post<{ proposalId: string }>(`/v1/voice-agents/${encodeURIComponent(id)}/restore`, {
      versionId,
      baseVersionId,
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
  keepFeatureBuild(
    draftId: string,
    action: FeatureBuildAction,
    allowAccess?: string,
    reviewImpact?: string,
  ) {
    return this.post<FeatureBuildReceipt>(`/v1/builds/${encodeURIComponent(draftId)}/keep`, {
      action,
      allowAccess,
      reviewImpact,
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
    return this.request<SavedItemDeleted>(`/v1/views/${encodeURIComponent(id)}`, {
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
   * Events attached to a record, including rollups, newest first with `via`.
   * `link` narrows to participant, about or field. `channel` filters by source.
   * Use `include: 'channels'` on the first unfiltered page for all sources.
   */
  recordEvents(
    id: string,
    options: PageOptions & { link?: EventAttachment; channel?: string; include?: 'channels' } = {},
  ) {
    const { signal, ...params } = options;
    return this.get<AttachedEventPage>(
      `/v1/records/${encodeURIComponent(id)}/events`,
      params,
      signal,
    );
  }
  /** People-facing activity on a record, including visible job outcomes and team comments. */
  recordActivity(
    id: string,
    options: PageOptions & {
      types?: RecordActivityKind[];
      channel?: string;
      fields?: string[];
      q?: string;
    } = {},
  ) {
    const { signal, types, fields, ...params } = options;
    return this.get<RecordActivityPage>(
      `/v1/records/${encodeURIComponent(id)}/activity`,
      { ...params, types: types?.join(','), fields: fields?.join(',') },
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
  /** Items imported or skipped before someone in them was in the workspace, who now is. */
  awaitedSourceItems(installationId: string) {
    return this.get<{ items: { sourceItemId: string; people: string[] }[] }>(
      `/v1/extensions/${encodeURIComponent(installationId)}/source-items/awaited`,
    );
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
  /** Whether a workspace email address is free; without a name, the suggested one. */
  checkInboxAddress(name?: string, signal?: AbortSignal) {
    return this.get<InboxAddressCheck>(
      '/v1/extensions/resend-inbox/address',
      name === undefined ? {} : { name },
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
  publishJobDraft(
    draftId: string,
    input: { allowAccess?: string | undefined; pendingWork?: 'drain' | 'discard' | undefined } = {},
  ) {
    return this.post<{ versionId: string }>(
      `/v1/job-drafts/${encodeURIComponent(draftId)}/publish`,
      input,
    );
  }
  /** Declines a draft nobody has decided yet. What is live stays as it is. */
  declineJobDraft(draftId: string) {
    return this.post<void>(`/v1/job-drafts/${encodeURIComponent(draftId)}/decline`, {});
  }
  decideJobDraftAccess(draftId: string, action: 'request' | 'decline') {
    return this.post<{ status: string }>(`/v1/job-drafts/${encodeURIComponent(draftId)}/access`, {
      action,
    });
  }
  restoreJobPlanVersion(planId: string, versionId: string, baseVersionId: string, key: string) {
    return this.post<JobDraftReference>(
      `/v1/job-plans/${encodeURIComponent(planId)}/versions/${encodeURIComponent(versionId)}/restore`,
      { baseVersionId },
      undefined,
      key,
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
  /** Tries every job of a plan that has an error now, instead of at its next try. */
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
  /** Closes the review. Nothing starts. */
  declineJobBulkReview(planId: string, reviewId: string) {
    return this.send<void>(
      'DELETE',
      `/v1/job-plans/${encodeURIComponent(planId)}/jobs/bulk-reviews/${encodeURIComponent(reviewId)}`,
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
  // Agents (agents-rebuild-step-1 §9). The server has these only with `RETAINER_AGENTS` on.
  agents({ signal, ...params }: PageOptions & AgentFilter = {}) {
    return this.get<AgentPage<AgentSummary>>('/v1/agents', params, signal);
  }
  /** One agent, with the definition that runs and what the caller may do next. */
  agent(agentId: string, signal?: AbortSignal) {
    return this.get<AgentDetail>(`/v1/agents/${encodeURIComponent(agentId)}`, {}, signal);
  }
  /** What a definition can name: record types, extension tools, and the types its code is checked against. */
  agentCapabilities(signal?: AbortSignal) {
    return this.get<AgentCapabilities>('/v1/agents/capabilities', {}, signal);
  }
  /** One version, with the state and the problems of its code's check. */
  agentVersion(agentId: string, versionId: string, signal?: AbortSignal) {
    return this.get<AgentVersionDetail>(
      `/v1/agents/${encodeURIComponent(agentId)}/versions/${encodeURIComponent(versionId)}`,
      {},
      signal,
    );
  }
  /** Every version, newest first. */
  agentVersions(agentId: string, { signal, ...params }: PageOptions = {}) {
    return this.get<AgentPage<AgentVersionSummary>>(
      `/v1/agents/${encodeURIComponent(agentId)}/versions`,
      params,
      signal,
    );
  }
  /** Runs one version once on a sample and holds everything it would do. `assignment` has the result. */
  testAgent(agentId: string, input: TestAgentInput) {
    return this.post<AgentTestReceipt>(`/v1/agents/${encodeURIComponent(agentId)}/test`, input);
  }
  /** What the agent and people said to each other, on every channel. */
  agentConversations(
    agentId: string,
    { signal, ...params }: PageOptions & AgentConversationFilter = {},
  ) {
    return this.get<AgentPage<AgentConversation>>(
      `/v1/agents/${encodeURIComponent(agentId)}/conversations`,
      params,
      signal,
    );
  }
  /** One conversation's latest messages, or a call's turns. `nextCursor` goes to earlier ones. */
  agentConversation(agentId: string, key: string, { signal, ...params }: PageOptions = {}) {
    return this.get<AgentConversationDetail>(
      `/v1/agents/${encodeURIComponent(agentId)}/conversations/${encodeURIComponent(key)}`,
      params,
      signal,
    );
  }
  /** What fired the agent's triggers, newest first, and why some of it started nothing. */
  agentTriggerActivity(agentId: string, { signal, ...params }: PageOptions = {}) {
    return this.get<AgentPage<AgentTriggerActivity>>(
      `/v1/agents/${encodeURIComponent(agentId)}/triggers/activity`,
      params,
      signal,
    );
  }
  /** A new agent is a draft until `setAgentState(id, 'on')`. */
  createAgent(input: CreateAgentInput) {
    return this.post<AgentDetail>('/v1/agents', input);
  }
  /** Saves a version. Without code it runs from the next run, with code once its check passed. `undo.versionId` is the version to restore. */
  saveAgentVersion(agentId: string, input: SaveAgentVersionInput) {
    return this.post<AgentVersionSaved>(
      `/v1/agents/${encodeURIComponent(agentId)}/versions`,
      input,
    );
  }
  /** The undo of `saveAgentVersion`: an earlier version runs again. */
  restoreAgentVersion(agentId: string, versionId: string) {
    return this.post<AgentDetail>(
      `/v1/agents/${encodeURIComponent(agentId)}/versions/${encodeURIComponent(versionId)}/restore`,
      {},
    );
  }
  /** Turns an agent on, pauses it or archives it. Archiving stops its assignments for good. */
  setAgentState(agentId: string, state: Exclude<AgentState, 'draft'>) {
    return this.post<AgentDetail>(`/v1/agents/${encodeURIComponent(agentId)}/state`, { state });
  }
  /** Starts an assignment. The same `idempotencyKey` returns the assignment it started. */
  startAssignment(agentId: string, input: StartAssignmentInput) {
    return this.post<AssignmentReceipt>(
      `/v1/agents/${encodeURIComponent(agentId)}/assignments`,
      input,
    );
  }
  /** A message to the agent starts an assignment with the message as its goal. */
  messageAgent(agentId: string, input: AgentMessageInput) {
    return this.post<AssignmentReceipt>(
      `/v1/agents/${encodeURIComponent(agentId)}/messages`,
      input,
    );
  }
  /** Reports for workspace readers, most recent first. */
  agentUpdates({ signal, ...params }: PageOptions & { agent?: string } = {}) {
    return this.get<AgentPage<AgentUpdate>>('/v1/agent-updates', params, signal);
  }

  /** Assignments, newest first. Give `agent`, `about` (a record), or `attention: 'mine'`. */
  assignments({ signal, ...params }: PageOptions & AssignmentFilter = {}) {
    return this.get<AgentPage<AssignmentSummary>>('/v1/assignments', params, signal);
  }
  /** One assignment, with its notes, open questions and what the caller may do next. */
  assignment(assignmentId: string, signal?: AbortSignal) {
    return this.get<AssignmentDetail>(
      `/v1/assignments/${encodeURIComponent(assignmentId)}`,
      {},
      signal,
    );
  }
  assignmentRuns(assignmentId: string, { signal, ...params }: PageOptions = {}) {
    return this.get<AgentPage<AssignmentRun>>(
      `/v1/assignments/${encodeURIComponent(assignmentId)}/runs`,
      params,
      signal,
    );
  }
  assignmentActions(assignmentId: string, { signal, ...params }: PageOptions = {}) {
    return this.get<AgentPage<AssignmentAction>>(
      `/v1/assignments/${encodeURIComponent(assignmentId)}/actions`,
      params,
      signal,
    );
  }
  /** Tells a live assignment something. It reads the message in its next run. */
  messageAssignment(assignmentId: string, input: AgentMessageInput) {
    return this.post<{ delivered: true; assignment: AssignmentSummary }>(
      `/v1/assignments/${encodeURIComponent(assignmentId)}/messages`,
      input,
    );
  }
  /** Answers a question the assignment asked, with text or one of its options. */
  answerAssignmentQuestion(assignmentId: string, questionId: string, input: AnswerQuestionInput) {
    return this.post<{ answered: true }>(
      `/v1/assignments/${encodeURIComponent(assignmentId)}/questions/${encodeURIComponent(questionId)}/answer`,
      input,
    );
  }
  /** Says whether an action with an unknown result happened, or drops it. */
  resolveAssignmentAction(assignmentId: string, actionId: string, input: ResolveActionInput) {
    return this.post<{ actionId: string; status: string }>(
      `/v1/assignments/${encodeURIComponent(assignmentId)}/actions/${encodeURIComponent(actionId)}/resolve`,
      input,
    );
  }
  stopAssignment(assignmentId: string) {
    return this.post<AssignmentSummary>(
      `/v1/assignments/${encodeURIComponent(assignmentId)}/stop`,
      {},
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
    /** Only live jobs that carry an error (true) or that don't (false). */
    failing?: boolean;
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
  /** Takes back a note you sent, while the job has not read it. */
  withdrawJobNote(jobId: string, receiptId: string) {
    return this.send<void>(
      'DELETE',
      `/v1/jobs/${encodeURIComponent(jobId)}/deliveries/${encodeURIComponent(receiptId)}`,
    );
  }
  stopJob(jobId: string) {
    return this.post<JobDetail>(`/v1/jobs/${encodeURIComponent(jobId)}/stop`, {});
  }
  acknowledgeMissedJobStart(jobId: string) {
    return this.post<JobDetail>(
      `/v1/jobs/${encodeURIComponent(jobId)}/acknowledge-missed-start`,
      {},
    );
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
    return this.send<SavedItemDeleted>('DELETE', `/v1/dashboards/${encodeURIComponent(id)}`);
  }

  /** The workspace's pages, newest first (docs/specs/pages.md). */
  pages({
    signal,
    ...params
  }: {
    deleted?: boolean;
    /** Only pages filled from this record's type, each with its open link to it. */
    record?: string;
    cursor?: string;
    limit?: number;
    signal?: AbortSignal;
  } = {}) {
    return this.get<PagesPage<PageSummary>>('/v1/pages', params, signal);
  }
  /** `source` adds the draft's HTML and fields, or those of `version`. */
  page(id: string, options: { source?: boolean; version?: number; signal?: AbortSignal } = {}) {
    return this.get<PageDetail>(
      `/v1/pages/${encodeURIComponent(id)}`,
      { include: options.source ? 'source' : undefined, version: options.version },
      options.signal,
    );
  }
  /** An address for one file beside the draft, or beside a version. It lasts a minute. */
  pageFile(id: string, name: string, version?: number) {
    return this.get<import('@retainer/shared').FileTransfer>(
      `/v1/pages/${encodeURIComponent(id)}/files/${encodeURIComponent(name)}`,
      { version },
    );
  }
  createPage(input: CreatePageInput, idempotencyKey?: string) {
    return this.post<SavedPage>('/v1/pages', input, undefined, idempotencyKey);
  }
  /** Changes the draft, whole or by `edits`. Refused when `revision` is no longer the current one. */
  updatePage(id: string, input: UpdatePageInput) {
    return this.send<SavedPage>('PATCH', `/v1/pages/${encodeURIComponent(id)}`, input);
  }
  /** A URL that shows the page for 15 minutes, and exactly what a visitor would see. */
  previewPage(id: string, input: PreviewPageInput = {}, signal?: AbortSignal) {
    return this.post<PagePreview>(`/v1/pages/${encodeURIComponent(id)}/preview`, input, signal);
  }
  publishPage(id: string, revision: number) {
    return this.post<PublishedPage>(`/v1/pages/${encodeURIComponent(id)}/publish`, { revision });
  }
  /** Makes an earlier version live on every link. The draft stays as it is. */
  makePageVersionLive(id: string, version: number) {
    return this.post<PublishedPage>(`/v1/pages/${encodeURIComponent(id)}/use-version`, { version });
  }
  /** The permanent address of a page, or of a page and a record. Asking again returns the same one. */
  sharePage(id: string, input: SharePageInput = {}) {
    return this.post<SharedPage>(`/v1/pages/${encodeURIComponent(id)}/share`, input);
  }
  /** Pauses every link. Publishing again reopens them. */
  unpublishPage(id: string) {
    return this.post<PageDetail>(`/v1/pages/${encodeURIComponent(id)}/unpublish`);
  }
  deletePage(id: string) {
    return this.send<DeletedPage>('DELETE', `/v1/pages/${encodeURIComponent(id)}`);
  }
  restorePage(id: string) {
    return this.post<PageDetail>(`/v1/pages/${encodeURIComponent(id)}/restore`);
  }
  pageLinks(pageId: string, { signal, ...params }: PageOptions & { query?: string } = {}) {
    return this.get<PagesPage<PageLink>>(
      `/v1/pages/${encodeURIComponent(pageId)}/links`,
      params,
      signal,
    );
  }
  /** Stops a link for good. Sharing again makes a new address. */
  stopPageLink(id: string) {
    return this.post<PageLink>(`/v1/page-links/${encodeURIComponent(id)}/stop`);
  }
  /** What visitors sent. Answers are untrusted text. */
  pageSubmissions({
    signal,
    ...params
  }: {
    page?: string;
    /** Needs `page`. */
    version?: number;
    link?: string;
    record?: string;
    deleted?: boolean;
    cursor?: string;
    limit?: number;
    signal?: AbortSignal;
  } = {}) {
    return this.get<PagesPage<PageSubmission>>('/v1/page-submissions', params, signal);
  }
  pageSubmission(id: string, signal?: AbortSignal) {
    return this.get<PageSubmissionDetail>(
      `/v1/page-submissions/${encodeURIComponent(id)}`,
      {},
      signal,
    );
  }
  deletePageSubmission(id: string) {
    return this.send<DeletedPageSubmission>(
      'DELETE',
      `/v1/page-submissions/${encodeURIComponent(id)}`,
    );
  }
  restorePageSubmission(id: string) {
    return this.post<PageSubmissionDetail>(
      `/v1/page-submissions/${encodeURIComponent(id)}/restore`,
    );
  }

  createAgentChat(signal?: AbortSignal, client?: 'web' | 'cli') {
    return this.post<AgentChat>('/v1/agent/chats', { client }, signal);
  }
  /** The person's chat beside a page: the open one, or a new one. */
  pageChat(pageId: string, signal?: AbortSignal) {
    return this.post<AgentChat>(`/v1/agent/page-chats/${encodeURIComponent(pageId)}`, {}, signal);
  }
  /** A new chat of the person's, open beside one agent. */
  chatAboutAgent(agentId: string, signal?: AbortSignal) {
    return this.post<AgentChat>(`/v1/agent/agent-chats/${encodeURIComponent(agentId)}`, {}, signal);
  }
  automationChat(planId: string, signal?: AbortSignal) {
    return this.post<AgentChat>(
      `/v1/agent/automation-chats/${encodeURIComponent(planId)}`,
      {},
      signal,
    );
  }
  automationRequestChat(requestId: string, signal?: AbortSignal) {
    return this.post<AgentChat>(
      `/v1/agent/automation-request-chats/${encodeURIComponent(requestId)}`,
      {},
      signal,
    );
  }
  voiceAutomationChat(id: string, signal?: AbortSignal) {
    return this.post<AgentChat>(
      `/v1/agent/voice-automation-chats/${encodeURIComponent(id)}`,
      {},
      signal,
    );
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
  agentQuestion(id: string, signal?: AbortSignal) {
    return this.get<{ id: string; question: string; options: string[] }>(
      `/v1/review/questions/${encodeURIComponent(id)}`,
      {},
      signal,
    );
  }
  answerAgentQuestion(id: string, answer: { text?: string; option?: string }) {
    return this.post<{ id: string; status: 'answered'; answerId: string }>(
      `/v1/review/requests/${encodeURIComponent(id)}/answer`,
      answer,
    );
  }
  /** Takes back one answer, while the job has not read it. The question opens again. */
  withdrawAgentAnswer(id: string, answerId: string) {
    return this.send<void>(
      'DELETE',
      `/v1/review/requests/${encodeURIComponent(id)}/answers/${encodeURIComponent(answerId)}`,
    );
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
/** A window that is already open, so there is nothing to approve. */
export type OpenCliWindow = CliApproval & { status: 'approved'; windows?: CliApproval[] };
export type CliApproval = {
  mode?: 'present' | 'unattended';
  id: string;
  kind: 'elevation' | 'action';
  status: 'pending' | 'approved' | 'denied' | 'used' | 'ended' | 'expired';
  /** A window ends here unless it is used before, which moves it. */
  expiresAt: string;
  /** The latest a used window can last. Absent when its length is fixed. */
  endsAt?: string;
  resultId: string | null;
  workspaceId?: string;
  organizationId?: string;
  targetName: string;
  /** Every workspace, when one request covers several. */
  workspaces?: { id: string; name: string }[];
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
  /** This login makes the decisions its person asks for (agent-trust spec 5). */
  canActForYou?: boolean;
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
  /** A workspace's people and roles, as its settings show them; without an ID, as on `RetainerClient`. */
  override members(workspaceId: string): Promise<{ members: Member[] }>;
  override members(options?: Parameters<RetainerClient['members']>[0]): Promise<MemberPage>;
  override members(
    input: string | Parameters<RetainerClient['members']>[0] = {},
  ): Promise<{ members: Member[] } | MemberPage> {
    return typeof input === 'string'
      ? this.get<{ members: Member[] }>(`${ws(input)}/members`)
      : super.members(input);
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
    operation: 'archive job plan' | 'enable extension' | 'remove extension',
    id: string,
  ) {
    return this.send<CliApprovalRequest>('POST', '/account/cli/actions', { operation, id });
  }
  startElevation(input: {
    unattended?: boolean;
    workspaceIds?: string[];
    organizationId?: string;
    /** Only for unattended work. */
    minutes?: number;
    reason?: string;
  }) {
    return this.send<CliApprovalRequest | OpenCliWindow>('POST', '/account/cli/approvals', input);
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
