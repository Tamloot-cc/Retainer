#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import {
  type CliAccount,
  type CliOrganization,
  type CliWorkspace,
  type PrepareBuildInput,
  RetainerAccountClient,
  RetainerApiError,
  RetainerUnsupportedFeatureError,
} from '@retainer/sdk';
import {
  type AutomationStatus,
  agentConversationFilterSchema,
  agentFilterSchema,
  assignmentFilterSchema,
  automationChangeInput,
  automationChannel,
  automationFilter,
  automationPrepareInput,
  automationPreviewInput,
  automationRef,
  automationVoiceTest,
  type CreateDashboard,
  jobState,
  jobTriggerPreviewInput,
  pinnedMcpAddress,
  resolveActionSchema,
  type StartAssignmentInput,
  type TestAgentInput,
} from '@retainer/shared';
import { interactiveChat, sendMessage, startFailure } from './agent-chat.js';
import { commandGroups } from './commands.js';
import {
  getTokens,
  KeyMode,
  LoginRequired,
  type LoginStatus,
  login,
  refreshWhileLocked,
  serverOrigin,
} from './oauth.js';
import { PageFolderError, pullPage, pushPage } from './page-folder.js';
import { credentials, locked, loginFile, readJson, updateCredentials } from './store.js';
import { approvalExit } from './wait.js';

type Command = (typeof commandGroups)[number]['commands'][number];
const commands = commandGroups.flatMap<Command>(({ commands }) => commands);

const noArguments = new Set([
  'login',
  'logout',
  'whoami',
  'workspaces',
  'members',
  'members former',
  'assigned',
  'invitations',
  'keys',
  'connections',
  'review',
  'dashboard create',
  'schema-changes',
  'templates',
  'schema-changes propose',
  'extensions',
  'jobs',
  'automation list',
  'automation capabilities',
  'automation changes',
  'voice-agent numbers',
  'automation prepare',
  'automation change',
  'job-plans',
  'job-plan prepare',
  'job capabilities',
  'build prepare',
  'schema',
  'calendar',
  'dashboards',
  'events query',
  'event log',
  'records delete-impact',
  'page list',
  'page answers',
  'whatsapp chats',
  'agents',
  'agent capabilities',
  'agent create',
]);
const twoArguments = new Set([
  'role',
  'record merge',
  'job-plan preview',
  'job-plan approve',
  'job-plan withdraw',
  'page pull',
  'page use-version',
  'agent restore',
  'agent version',
  'agent conversation',
  'assignment answer',
  'assignment resolve',
]);
const fileCommands = new Set([
  'schema-changes propose',
  'calendar',
  'automation prepare',
  'automation change',
  'automation preview',
  'job bulk-prepare',
  'job-plan preview',
  'job-plan prepare',
  'job-plan run-now',
  'job-plan held',
  'job-plan trigger-preview',
  'build prepare',
  'record create',
  'record update',
  'record upsert',
  'event log',
  'event correct',
  'event link',
  'memory remember',
  'view create',
  'view update',
  'dashboard create',
  'dashboard update',
  'agent create',
  'agent save',
  'agent start',
  'agent test',
]);

/** Options that only these commands take. Anywhere else they are refused, never ignored. */
const ownOptions: Record<string, readonly (keyof Options)[]> = {
  'page list': ['deleted'],
  'page pull': ['version', 'force'],
  'page push': ['publish'],
  'page publish': ['revision'],
  'page share': ['existing'],
  'page answers': ['page', 'deleted'],
  'page answer': ['delete', 'restore'],
  'whatsapp chats': ['unmatched'],
  'assignment answer': ['option'],
  'assignment resolve': ['outcome'],
  agents: ['object-type'],
  assignments: ['about', 'attention', 'kind'],
  'agent conversations': ['assignment'],
};
/** Every option these commands take, besides the ones all commands share. */
const onlyOptions: Record<string, readonly (keyof Options)[]> = {
  'whatsapp chats': ['query', 'object', 'unmatched', 'record', 'number', 'cursor'],
  'whatsapp chat': ['cursor'],
  'whatsapp page': [],
  assignments: ['about', 'attention', 'kind', 'state', 'cursor'],
  'agent updates': ['cursor'],
  'agent conversations': ['assignment', 'channel', 'cursor'],
  'agent conversation': ['cursor'],
};
const sharedOptions: readonly string[] = [
  'json',
  'help',
  'server',
  'workspace',
  'remote',
  'reason',
] satisfies (keyof Options)[];
const allOwnOptions = [...new Set(Object.values(ownOptions).flat())];

const needsKey = new Set([
  'job note',
  'job-plan run-now',
  'agent start',
  'agent test',
  'agent message',
  'assignment message',
]);
const needsMessage = new Set(['job note', 'agent message', 'assignment message']);

function validateArguments(command: string, args: string[], options: Options) {
  const expected =
    command === 'job-plan preview-status'
      ? 3
      : noArguments.has(command)
        ? 0
        : twoArguments.has(command)
          ? 2
          : 1;
  const optional =
    command === 'mcp-address' ||
    command === 'agent chat' ||
    command === 'guide' ||
    command === 'extension address' ||
    command === 'elevate' ||
    command === 'automation preview' ||
    command === 'page push' ||
    (command === 'page pull' && args.length > 0) ||
    command === 'whatsapp page' ||
    command === 'agent updates' ||
    command === 'assignments';
  const many = command === 'record delete' && args.length > 0;
  if (many) required(options.reason, '--reason');
  if (!many && (args.length > expected || (args.length !== expected && !optional)))
    throw new Usage(`Check the arguments for retainer ${command} with retainer --help.`);
  if (options['dangerously-skip-permissions']) {
    if (command !== 'elevate' || options.end || options.org)
      throw new Usage(
        'Use --dangerously-skip-permissions only when requesting workspace elevation.',
      );
    required(options.reason, '--reason');
  }
  if (command === 'role' && !!options.org === !!options.workspace?.length)
    throw new Usage('Choose either --org or --workspace for a role change.');
  if (command === 'duplicates merge') required(options.keep, '--keep');
  if (fileCommands.has(command)) required(options.file, '--file <path|->');
  if (needsKey.has(command)) required(options['idempotency-key'], '--idempotency-key <key>');
  if (options.remote && command === 'build prepare') required(options.reason, '--reason');
  if (options.draft && (command !== 'job-plan show' || !options['for-edit']))
    throw new Usage('--draft requires job-plan show --for-edit.');
  if (options['for-edit'] && command !== 'job-plan show')
    throw new Usage('--for-edit applies to job-plan show.');
  if (needsMessage.has(command)) required(options.message, '--message <text>');
  if (command === 'assignments' && !args[0] && !options.about && options.attention !== 'mine')
    throw new Usage('Say which assignments: <agent>, --about <record> or --attention mine.');
  if (command === 'assignment answer' && !options.option === !options.message)
    throw new Usage('Answer with --option <option> or --message <text>.');
  if (
    command === 'assignment resolve' &&
    !resolveActionSchema.shape.outcome.safeParse(options.outcome).success
  )
    throw new Usage('Give --outcome done, not_done or dropped.');
  if (
    command === 'job-plan pause' ||
    command === 'job-plan resume' ||
    command === 'job-plan stop-all' ||
    command === 'job-plan retry-all'
  )
    required(options['expected-version'], '--expected-version <version>');
  if (command === 'jobs' && !jobState.optional().safeParse(options.state).success)
    throw new Usage(`Choose a job state from ${jobState.options.join(', ')}.`);
  if (options.failing && command !== 'jobs') throw new Usage('--failing applies to jobs.');
  if (command === 'jobs' && (options.record?.length ?? 0) > 1)
    throw new Usage('Give one --record <id>.');
  if (command === 'records delete-impact' && !options.record?.length)
    throw new Usage('Give at least one --record <id>.');
  const only = onlyOptions[command];
  const given = (Object.keys(options) as (keyof Options)[]).filter(
    (name) => options[name] !== undefined,
  );
  const misplaced = given.find((name) =>
    only
      ? !only.includes(name) && !sharedOptions.includes(name)
      : allOwnOptions.includes(name) && !ownOptions[command]?.includes(name),
  );
  if (misplaced) throw new Usage(`--${misplaced} does not apply to retainer ${command}.`);
  if (command === 'page publish') required(options.revision, '--revision <n>');
  if (command === 'page answer' && options.delete && options.restore)
    throw new Usage('Give --delete or --restore, not both.');
  if (
    (command.startsWith('page ') || command === 'whatsapp chats') &&
    (options.record?.length ?? 0) > 1
  )
    throw new Usage('Give one --record <id>.');
  if (command === 'whatsapp page' && args[0] && !['on', 'off'].includes(args[0]))
    throw new Usage('Use whatsapp page on or whatsapp page off.');
  if (command === 'key create' && !['read', 'write', 'schema'].includes(options.access ?? ''))
    throw new Usage('Choose --access read, write or schema.');
}

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      server: { type: 'string' },
      org: { type: 'string' },
      workspace: { type: 'string', multiple: true },
      minutes: { type: 'string' },
      reason: { type: 'string' },
      'dangerously-skip-permissions': { type: 'boolean' },
      remote: { type: 'boolean', default: process.env.RETAINER_REMOTE === '1' },
      end: { type: 'boolean' },
      template: { type: 'string' },
      'org-role': { type: 'string' },
      role: { type: 'string', multiple: true },
      approval: { type: 'string' },
      access: { type: 'string' },
      keep: { type: 'string' },
      message: { type: 'string' },
      file: { type: 'string' },
      record: { type: 'string', multiple: true },
      plan: { type: 'string' },
      'for-edit': { type: 'boolean' },
      draft: { type: 'string' },
      state: { type: 'string' },
      failing: { type: 'boolean' },
      filter: { type: 'string' },
      channel: { type: 'string' },
      query: { type: 'string' },
      object: { type: 'string' },
      'object-type': { type: 'string' },
      unmatched: { type: 'boolean' },
      after: { type: 'string' },
      cursor: { type: 'string' },
      'expected-version': { type: 'string' },
      'idempotency-key': { type: 'string' },
      number: { type: 'string' },
      'remove-link': { type: 'string' },
      version: { type: 'string' },
      revision: { type: 'string' },
      page: { type: 'string' },
      force: { type: 'boolean' },
      publish: { type: 'boolean' },
      existing: { type: 'boolean' },
      delete: { type: 'boolean' },
      restore: { type: 'boolean' },
      deleted: { type: 'boolean' },
      about: { type: 'string' },
      attention: { type: 'string' },
      kind: { type: 'string' },
      assignment: { type: 'string' },
      option: { type: 'string' },
      outcome: { type: 'string' },
    },
  });
}
type Options = ReturnType<typeof parse>['values'];
type Result = { data: unknown; exit?: number };
const waiting = (data: unknown): Result => ({ data, exit: 6 });
const done = (data: unknown): Result => ({ data });

type RemoteScreen = Parameters<RetainerAccountClient['remoteLink']>[0];
/** A server-built link to the screen, emailed to the signed-in person with --reason. */
const remoteUrl = async (api: RetainerAccountClient, options: Options, screen: RemoteScreen) =>
  (await api.remoteLink(screen, required(options.reason, '--reason'))).url;
class Usage extends Error {}
/** The filters given, or what is wrong with one, before anything is asked of the server. */
function filters<T>(
  schema: {
    safeParse(input: unknown): {
      success: boolean;
      data?: T;
      error?: { issues: { path: PropertyKey[]; message: string }[] };
    };
  },
  given: Record<string, string | undefined>,
): T {
  const set = Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined));
  const parsed = schema.safeParse(set);
  if (parsed.success) return parsed.data as T;
  const [issue] = parsed.error?.issues ?? [];
  throw new Usage(`Check ${issue?.path.join('.') || 'the options'}: ${issue?.message}`);
}
function required(value: string | undefined, name: string) {
  if (!value) throw new Usage(`Give ${name}.`);
  return value;
}
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

const fileText = (path: string) => (path === '-' ? text(process.stdin) : readFile(path, 'utf8'));

function wholeNumber(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d{0,8}$/.test(value)) throw new Usage(`Give --${name} as a whole number from 1.`);
  return Number(value);
}

async function jsonInput(path: string): Promise<unknown> {
  const source = await fileText(path);
  try {
    return JSON.parse(source);
  } catch {
    throw new Usage('Provide valid JSON in the input file or stdin.');
  }
}

const unauthorized = (error: unknown): error is RetainerApiError =>
  error instanceof RetainerApiError && error.status === 401;

const unattendedIn = (account: CliAccount, workspaceId: string) =>
  !!account.elevations?.some((e) => e.workspaceId === workspaceId && e.mode === 'unattended');

class CommandContext {
  private identity?: Promise<CliAccount>;
  private tokens?: Promise<Awaited<ReturnType<typeof getTokens>>>;
  target?: { type: 'workspace' | 'org'; selector: string };
  constructor(
    readonly server: string,
    readonly options: Options,
    readonly savedWorkspace?: string,
  ) {}
  async client(workspace?: CliWorkspace) {
    this.tokens ??= getTokens(this.server);
    return new RetainerAccountClient({
      baseUrl: this.server,
      accessToken: (await this.tokens).accessToken,
      ...(workspace ? { workspace: workspace.id } : {}),
      ...(this.options.remote ? { remote: { reason: this.options.reason } } : {}),
      ...(this.options.approval ? { approval: this.options.approval } : {}),
      fetch: (input, init) =>
        fetch(input, { ...init, signal: AbortSignal.timeout(29_000), redirect: 'error' }),
    });
  }
  account() {
    this.identity ??= this.fetchAccount();
    return this.identity;
  }
  /** `/account` says who the login is, so a 401 there refuses the login itself. */
  async fetchAccount() {
    const client = await this.client();
    try {
      return await client.account();
    } catch (error) {
      if (unauthorized(error)) throw new LoginRequired(error.message);
      throw error;
    }
  }
  explicitWorkspace() {
    // The global flag and a command's own flag may both name the same workspace.
    const named = [...new Set(this.options.workspace ?? [])];
    if (named.length > 1) throw new Usage('Give one --workspace.');
    return named[0];
  }
  async workspace(selector?: string): Promise<CliWorkspace> {
    const flag = this.explicitWorkspace();
    const name = required(
      selector ?? flag ?? process.env.RETAINER_WORKSPACE ?? this.savedWorkspace,
      '--workspace <slug|id>',
    );
    const workspace = await this.workspaceNamed(name);
    if (flag && flag !== workspace.id && flag !== workspace.slug)
      throw new Usage('The workspace argument and --workspace refer to different targets.');
    this.target = { type: 'workspace', selector: workspace.slug };
    return workspace;
  }
  /** One of several workspaces a command names. */
  async workspaceNamed(selector: string) {
    const all = (await this.account()).organizations.flatMap(({ workspaces }) => workspaces);
    const workspace = all.find((w) => w.id === selector || w.slug === selector);
    if (!workspace)
      throw new Usage(`Workspace "${selector}" is not available. Run retainer workspaces.`);
    return workspace;
  }
  async organization(allowWorkspaceOptions = false): Promise<CliOrganization> {
    if (!allowWorkspaceOptions && this.options.workspace?.length)
      throw new Usage('Use --org for this organization command.');
    const all = (await this.account()).organizations.filter(({ role }) => role !== 'member');
    const name = this.options.org;
    const matches = name
      ? all.filter(
          (org) =>
            org.id === name ||
            org.name.toLowerCase() === name.toLowerCase() ||
            org.name
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '-')
              .replace(/^-|-$/g, '') === name.toLowerCase(),
        )
      : all;
    if (matches.length !== 1 || !matches[0])
      throw new Usage('Give --org <slug|id> for an organization you manage. Run retainer whoami.');
    const org = matches[0];
    this.target = { type: 'org', selector: org.id };
    return org;
  }
  workspacePage(workspace: CliWorkspace, route: string) {
    return `${this.server}/app/w/${encodeURIComponent(workspace.slug)}/${route}`;
  }
}

/**
 * A route can refuse a login the server still takes elsewhere, so its 401 alone
 * does not mean the person has to log in again. Asks the server who this is.
 */
async function loginRefused(ctx: CommandContext) {
  try {
    await ctx.fetchAccount();
    return false;
  } catch (error) {
    return error instanceof LoginRequired;
  }
}

async function waitFor(ctx: CommandContext, id: string) {
  if (!uuid.test(id)) throw new Usage('Give the ID printed by login or an approval request.');
  const file = await readJson<LoginStatus>(loginFile(id));
  const deadline = Date.now() + 600_000;
  if (file) {
    for (;;) {
      const status = await readJson<LoginStatus>(loginFile(id));
      if (status?.status === 'done') {
        await rm(loginFile(id), { force: true });
        return done({ id, server: status.server, status: 'done' });
      }
      if (status?.status === 'denied') return { data: { id, status: 'denied' }, exit: 7 };
      if (status?.status === 'failed')
        throw new Error('The browser could not complete login. Run retainer login again.');
      if (status?.status === 'expired' || Date.now() >= Date.parse(file.expiresAt)) break;
      await delay(250);
    }
  } else {
    const api = await ctx.client();
    for (;;) {
      const approval = await api.approval(id);
      const exit = approvalExit(approval.status, Date.now() >= deadline);
      if (exit !== undefined) return { data: approval, exit };
      await delay(600);
    }
  }
  return { data: { id, status: 'expired' }, exit: 5 };
}

async function inboxPages(api: RetainerAccountClient) {
  const inbox = await api.review({ limit: 100 });
  let pending = inbox.nextCursors.pendingAssertions;
  let merges = inbox.nextCursors.mergeSuggestions;
  let jobs = inbox.nextCursors.jobQuestions;
  let deletions = inbox.nextCursors.deletionRequests;
  while (pending || merges || jobs || deletions) {
    const page = await api.review({
      limit: 100,
      ...(pending ? { pendingAssertionsCursor: pending } : {}),
      ...(merges ? { mergeSuggestionsCursor: merges } : {}),
      ...(deletions ? { deletionRequestsCursor: deletions } : {}),
      ...(jobs ? { jobQuestionsCursor: jobs } : {}),
    });
    if (pending) {
      inbox.pendingAssertions.push(...page.pendingAssertions);
      pending = page.nextCursors.pendingAssertions;
    }
    if (merges) {
      inbox.mergeSuggestions.push(...page.mergeSuggestions);
      merges = page.nextCursors.mergeSuggestions;
    }
    if (deletions) {
      inbox.deletionRequests.push(...page.deletionRequests);
      deletions = page.nextCursors.deletionRequests;
    }
    if (jobs) {
      inbox.jobQuestions?.push(...(page.jobQuestions ?? []));
      jobs = page.nextCursors.jobQuestions;
    }
  }
  return inbox;
}

async function proposedChanges(api: RetainerAccountClient) {
  const result = await api.schemaChanges({ status: 'proposed', limit: 100 });
  while (result.nextCursor) {
    const page = await api.schemaChanges({
      status: 'proposed',
      limit: 100,
      cursor: result.nextCursor,
    });
    result.changes.push(...page.changes);
    result.nextCursor = page.nextCursor;
  }
  return result;
}

async function getReview(ctx: CommandContext, id?: string) {
  const account = await ctx.account();
  const workspaces = ctx.explicitWorkspace()
    ? [await ctx.workspace()]
    : account.organizations.flatMap((org) => org.workspaces);
  for (const workspace of id ? workspaces : []) {
    const api = await ctx.client(workspace);
    const tryRead = async <T>(fn: () => Promise<T>) => {
      try {
        return await fn();
      } catch (error) {
        if (!(error instanceof RetainerApiError) || error.status !== 404) throw error;
      }
    };
    const [assertion, schemaChange, extension, deletionRequest] = await Promise.all([
      tryRead(() => api.assertion(id ?? '')),
      tryRead(() => api.schemaChange(id ?? '')),
      tryRead(() => api.extension(id ?? '')),
      tryRead(() => api.deletionRequest(id ?? '')),
    ]);
    if (assertion) return { workspace, assertion, record: await api.record(assertion.recordId) };
    if (deletionRequest)
      return {
        workspace,
        deletionRequest,
        url: ctx.options.remote
          ? await remoteUrl(api, ctx.options, {
              screen: 'record delete',
              target: deletionRequest.id,
            })
          : new URL(deletionRequest.reviewPath, ctx.server).toString(),
      };
    if (schemaChange || extension) return { workspace, schemaChange, extension };
    // null once a list ends: asking again without a cursor would restart it.
    let mergeCursor: string | null | undefined;
    let questionCursor: string | null | undefined;
    do {
      const page = await api.review({
        limit: 100,
        ...(mergeCursor ? { mergeSuggestionsCursor: mergeCursor } : {}),
        ...(questionCursor ? { jobQuestionsCursor: questionCursor } : {}),
      });
      const question = page.jobQuestions?.find((entry) => entry.id === id);
      if (question)
        return {
          workspace,
          question,
          url: question.job
            ? ctx.options.remote
              ? await remoteUrl(api, ctx.options, { screen: 'review', target: question.job.id })
              : ctx.workspacePage(workspace, `jobs/${question.job.id}`)
            : ctx.workspacePage(workspace, `review/questions/${question.id}`),
        };
      const suggestion = page.mergeSuggestions.find((entry) => entry.id === id);
      if (suggestion)
        return {
          workspace,
          suggestion,
          records: await Promise.all(suggestion.recordIds.map((recordId) => api.record(recordId))),
        };
      if (mergeCursor !== null) mergeCursor = page.nextCursors.mergeSuggestions;
      if (questionCursor !== null) questionCursor = page.nextCursors.jobQuestions ?? null;
    } while (mergeCursor || questionCursor);
  }
  if (id) throw new Usage('That review item was not found. Run retainer review.');
  return {
    workspaces: await Promise.all(
      workspaces.map(async (workspace) => {
        const api = await ctx.client(workspace);
        const [inbox, schemaChanges, extensions] = await Promise.all([
          inboxPages(api),
          proposedChanges(api),
          api.extensions(),
        ]);
        return {
          workspace,
          inbox,
          schemaChanges,
          extensions: extensions.installations,
          ...(inbox.jobQuestions
            ? { automationsUrl: ctx.workspacePage(workspace, 'automations?filter=attention') }
            : {}),
        };
      }),
    ),
  };
}

async function execute(ctx: CommandContext, command: string, args: string[]): Promise<Result> {
  const { options, server } = ctx;
  const first = () => required(args[0], 'the command argument');
  switch (command) {
    case 'login':
      return waiting(await login(server));
    case 'wait':
      return waitFor(ctx, first());
    case 'logout': {
      let warning: string | undefined;
      await locked(server, async () => {
        try {
          const { accessToken } = await refreshWhileLocked(server);
          const api = new RetainerAccountClient({
            baseUrl: server,
            accessToken,
            fetch: (input, init) =>
              fetch(input, { ...init, signal: AbortSignal.timeout(10_000), redirect: 'error' }),
          });
          await api.logout();
        } catch {
          warning = 'Disconnect this CLI login from Connected apps in Your account.';
        }
        await updateCredentials((file) => {
          delete file.servers[server];
          if (file.lastServer === server) {
            const replacement = Object.keys(file.servers).at(-1);
            if (replacement) file.lastServer = replacement;
            else delete file.lastServer;
          }
        });
      });
      return done({ server, signedOut: true, warning });
    }
    case 'whoami': {
      const account = await ctx.account();
      const selector =
        ctx.explicitWorkspace() ?? process.env.RETAINER_WORKSPACE ?? ctx.savedWorkspace;
      const workspace = selector
        ? account.organizations
            .flatMap((o) => o.workspaces)
            .find((w) => w.id === selector || w.slug === selector)
        : undefined;
      return done({
        ...account,
        server,
        workspace: workspace ?? null,
        mode:
          workspace && unattendedIn(account, workspace.id)
            ? 'unattended'
            : options.remote
              ? 'remote'
              : 'present',
        elevations: (account.elevations ?? []).map((value) => ({
          ...value,
          secondsLeft: Math.max(0, Math.floor((Date.parse(value.expiresAt) - Date.now()) / 1000)),
        })),
      });
    }
    case 'workspaces':
      return done({
        workspaces: (await ctx.account()).organizations.flatMap((org) => org.workspaces),
      });
    case 'review':
      return done(await getReview(ctx));
    case 'review show':
      return done(await getReview(ctx, first()));
    case 'elevate': {
      if (args.length && !options.end)
        throw new Usage('Only --end takes a window ID. Choose a workspace with --workspace.');
      const selected = [...new Set(options.workspace ?? [])];
      const organization = options.org ? await ctx.organization() : null;
      if (organization && selected.length)
        throw new Usage('Choose workspaces or one organization, not both.');
      if (options.end) {
        const api = await ctx.client();
        const [id] = args;
        if (id && (organization || selected.length))
          throw new Usage('Give a window ID, or a workspace or organization, not both.');
        const chosen = await Promise.all(selected.map((one) => ctx.workspaceNamed(one)));
        const windows = ((await ctx.account()).elevations ?? []).filter((e) =>
          id
            ? e.id === id
            : organization
              ? e.organizationId === organization.id
              : !chosen.length || chosen.some((workspace) => workspace.id === e.workspaceId),
        );
        if (id && !windows.length)
          throw new Usage(`No open window has the ID ${id}. "retainer whoami" lists them.`);
        await Promise.all(windows.map((e) => api.endElevation(e.id)));
        return done({ ended: windows.map((e) => e.id) });
      }
      const workspaces = organization
        ? []
        : selected.length > 1
          ? await Promise.all(selected.map((one) => ctx.workspaceNamed(one)))
          : [await ctx.workspace()];
      const unattended = options['dangerously-skip-permissions'];
      const minutes = options.minutes === undefined ? undefined : Number(options.minutes);
      if (minutes !== undefined && !unattended)
        throw new Usage(
          '--minutes is for unattended work. A window ends an hour after its last use, and after 8 hours at most.',
        );
      if (minutes !== undefined && (!Number.isInteger(minutes) || minutes < 1 || minutes > 720))
        throw new Usage('--minutes must be an integer from 1 to 720.');
      if (unattended && workspaces.length !== 1)
        throw new Usage('Unattended work covers one workspace at a time.');
      const api = await ctx.client(workspaces.length === 1 ? workspaces[0] : undefined);
      const result = await api.startElevation({
        ...(unattended ? { unattended } : {}),
        ...(organization
          ? { organizationId: organization.id }
          : { workspaceIds: workspaces.map(({ id }) => id) }),
        ...(minutes ? { minutes } : {}),
        ...(options.reason ? { reason: options.reason } : {}),
      });
      return 'status' in result ? done(result) : waiting(result);
    }
    case 'connections':
      if (!ctx.explicitWorkspace()) return done(await (await ctx.client()).connections());
      break;
    case 'invite':
    case 'invitations':
    case 'invitation revoke':
    case 'workspace create': {
      const organization = await ctx.organization(command === 'invite');
      const api = await ctx.client();
      const named = { organization: { id: organization.id, name: organization.name } };
      if (command === 'invitations')
        return done({ ...named, ...(await api.invitations(organization.id)) });
      if (command === 'invitation revoke') {
        await api.revokeInvitation(organization.id, first());
        return done({ ...named, revoked: first() });
      }
      if (command === 'workspace create')
        return done({
          ...named,
          ...(await api.createWorkspace({
            name: first(),
            organizationId: organization.id,
            ...(options.template ? { template: options.template } : {}),
          })),
        });
      const workspaces = options.workspace ?? [];
      const roles = options.role ?? [];
      if (workspaces.length !== roles.length)
        throw new Usage('Give one --role for each invited --workspace.');
      const grants = workspaces.map((selector, index) => {
        const workspace = organization.workspaces.find(
          (w) => w.id === selector || w.slug === selector,
        );
        if (!workspace) throw new Usage(`Workspace "${selector}" is outside this organization.`);
        return { workspaceId: workspace.id, role: required(roles[index], '--role') };
      });
      return done({
        ...named,
        ...(await api.invite(organization.id, {
          email: first(),
          role: options['org-role'] ?? 'member',
          workspaces: grants,
        })),
      });
    }
    case 'role':
    case 'remove': {
      const organization = options.org ? await ctx.organization() : undefined;
      const workspace = organization ? undefined : await ctx.workspace();
      const api = await ctx.client(workspace);
      const listing = organization
        ? await api.organization(organization.id)
        : await api.members(workspace?.id ?? '');
      const email = first().toLowerCase();
      const candidates = 'candidates' in listing ? listing.candidates : [];
      const member = [
        ...listing.members,
        ...(Array.isArray(candidates) ? (candidates as typeof listing.members) : []),
      ].find((m) => m.email.toLowerCase() === email);
      if (!member) throw new Usage('That member was not found in this target.');
      const target = organization
        ? { organizationId: organization.id }
        : { workspaceId: workspace?.id ?? '' };
      if (command === 'role')
        await api.setMemberRole(target, member.userId, required(args[1], 'the new role'));
      else await api.removeMember(target, member.userId);
      return done({
        ...target,
        userId: member.userId,
        email: member.email,
        role: command === 'role' ? args[1] : null,
      });
    }
  }

  const workspace = await ctx.workspace(
    ['workspace delete', 'mcp-address', 'use'].includes(command) ? args[0] : undefined,
  );
  const api = await ctx.client(workspace);
  const account = await ctx.account();
  const unattended = unattendedIn(account, workspace.id);
  /** Acts at once; otherwise the person decides on a page. */
  const direct = !!options.approval || unattended || !!account.canActForYou;
  const wrap = (value: unknown) => done({ workspace, result: value });
  const readInput = async <Input>(fallback?: Input): Promise<Input> => {
    if (!options.file && fallback !== undefined) return fallback;
    return (await jsonInput(required(options.file, '--file <path|->'))) as Input;
  };
  const screenLink = async (
    screen: string,
    target: string,
    url: string,
    extra: Omit<RemoteScreen, 'screen' | 'target'> = {},
  ) => (options.remote ? remoteUrl(api, options, { screen, target, ...extra }) : url);
  /** The status, or with --remote, the status with an emailed link to its decision. */
  const automationResult = async (result: AutomationStatus) => {
    if (!result.needsDecision || !options.remote) return wrap(result);
    const url = await remoteUrl(api, options, {
      screen: 'automation decide',
      target: result.requestId,
    });
    return wrap({ ...result, needsDecision: { ...result.needsDecision, url } });
  };
  /** The preview itself, or with --remote, the preview and the emailed link to review it. */
  const previewOrLink = async (preview: object, screen: RemoteScreen) => {
    if (!options.remote) return done(preview);
    const url = await remoteUrl(api, options, screen);
    return waiting({ ...preview, previewUrl: url, url });
  };
  const extensionPath = (suffix: string) =>
    ctx.workspacePage(workspace, `extensions/${encodeURIComponent(first())}${suffix}`);
  /** Runs as it is; `restoreBy` in the same answer says until when. */
  const undoCommand = (command: string) =>
    `retainer ${command} --workspace ${quote(workspace.slug)}`;
  const jobVersion = () => required(args[1], '<version>');
  const jobRequestKey = () => required(options['idempotency-key'], '--idempotency-key <key>');
  switch (command) {
    case 'schema':
      return wrap(await api.schema(undefined, { objects: options.object?.split(',') }));
    case 'calendar':
      return wrap(await api.getCalendar(await readInput()));
    case 'guide': {
      const { guides } = await api.agentBriefing();
      if (!args[0])
        return done({ guides: guides.map(({ name, description }) => ({ name, description })) });
      const guide = guides.find(({ name }) => name === args[0]);
      if (!guide)
        throw new Usage(`There is no guide "${args[0]}". Run retainer guide to list them.`);
      return done(guide);
    }
    case 'search':
      return wrap(await api.search({ query: first() }));
    case 'records query':
      return wrap(await api.queryRecords(first(), await readInput({})));
    case 'records aggregate':
      return wrap(await api.aggregate(first(), await readInput({})));
    case 'members search':
      return wrap(
        await api.members({
          search: first(),
          ...(options.cursor ? { cursor: options.cursor } : {}),
        }),
      );
    case 'members former':
      return wrap(
        await api.members({ former: true, ...(options.cursor ? { cursor: options.cursor } : {}) }),
      );
    case 'assigned':
      return wrap(await api.assigned());
    case 'record show':
      return wrap(await api.record(first()));
    case 'record context':
      return wrap(await api.context(first()));
    case 'record timeline':
      return wrap(await api.timeline(first(), options.cursor ? { cursor: options.cursor } : {}));
    case 'record create':
      return wrap(await api.createRecord(first(), await readInput(), options['idempotency-key']));
    case 'record upsert':
      return wrap(await api.upsertRecord(first(), await readInput()));
    case 'record update':
      return wrap(await api.patchRecord(first(), await readInput()));
    case 'record delete': {
      const request = await api.requestDeletion({
        recordIds: args,
        reason: required(options.reason, '--reason'),
      });
      const local = new URL(request.reviewPath, server).toString();
      try {
        return waiting({ ...request, url: await screenLink(command, request.id, local) });
      } catch (error) {
        // The request is already filed; asking again would file another one.
        return waiting({
          ...request,
          url: local,
          warning: `The request was filed, but its link was not emailed: ${(error as Error).message}`,
        });
      }
    }
    case 'record merge': {
      const mergedId = required(args[1], '<merge-id>');
      const preview = await api.previewRecordAction({ kind: 'merge', recordId: first(), mergedId });
      return previewOrLink(preview, {
        screen: command,
        target: preview.record.id,
        merged: mergedId,
      });
    }
    case 'records delete-impact':
      return wrap(await api.bulkDeleteImpact(options.record ?? []));
    case 'events query':
      return wrap(await api.queryEvents(await readInput({})));
    case 'event show':
      return wrap(await api.event(first()));
    case 'event content':
      return wrap(await api.eventContent(first(), options.after));
    case 'event log':
      return wrap(await api.logEvent(await readInput()));
    case 'event correct':
      return wrap(await api.correctSourceEvent(first(), await readInput()));
    case 'event link':
      return wrap(await api.addEventLinks(first(), await readInput()));
    case 'memory list':
      return wrap(await api.facts(first(), options.cursor ? { cursor: options.cursor } : {}));
    case 'memory remember':
      return wrap(await api.remember(first(), await readInput(), options['idempotency-key']));
    case 'views':
      return wrap(await api.views(first()));
    case 'view show':
      return wrap(await api.view(first()));
    case 'view create':
      return wrap(await api.createView(first(), await readInput()));
    case 'view update':
      return wrap(await api.updateView(first(), await readInput()));
    case 'view delete':
      return wrap(await api.deleteView(first()));
    case 'dashboards':
      return wrap(await api.dashboards());
    case 'dashboard show':
      return wrap(await api.dashboard(first()));
    case 'dashboard create':
      return wrap(
        await api.createDashboard({
          visibility: 'workspace',
          ...(await readInput<CreateDashboard>()),
        }),
      );
    case 'dashboard update':
      return wrap(await api.updateDashboard(first(), await readInput()));
    case 'dashboard delete':
      return wrap(await api.deleteDashboard(first()));
    case 'undo':
      return wrap(await api.undo(first()));
    case 'page list':
      return wrap(
        await api.pages({
          deleted: options.deleted,
          record: options.record?.[0],
          cursor: options.cursor,
        }),
      );
    case 'page show': {
      const page = await api.page(first());
      const record = options.record?.[0];
      return wrap(record ? { ...page, preview: await api.previewPage(page.id, { record }) } : page);
    }
    case 'page pull':
      return wrap(
        await pullPage(api, first(), args[1], {
          version: wholeNumber(options.version, 'version'),
          force: options.force,
        }),
      );
    case 'page push':
      return wrap(
        await pushPage(api, args[0], { record: options.record?.[0], publish: options.publish }),
      );
    case 'page publish':
      return wrap(
        await api.publishPage(
          first(),
          wholeNumber(required(options.revision, '--revision <n>'), 'revision') as number,
        ),
      );
    case 'page share':
      return wrap(
        await api.sharePage(first(), { record: options.record?.[0], existing: options.existing }),
      );
    case 'page links':
      return wrap(await api.pageLinks(first(), { query: options.query, cursor: options.cursor }));
    case 'page stop-link':
      return wrap(await api.stopPageLink(first()));
    case 'page use-version':
      return wrap(
        await api.makePageVersionLive(
          first(),
          wholeNumber(required(args[1], '<version>'), 'version') as number,
        ),
      );
    case 'page unpublish':
      return wrap(await api.unpublishPage(first()));
    case 'page delete': {
      const deleted = await api.deletePage(first());
      return wrap({ ...deleted, undo: undoCommand(`page restore ${deleted.id}`) });
    }
    case 'page restore':
      return wrap(await api.restorePage(first()));
    case 'page answers':
      return wrap(
        await api.pageSubmissions({
          page: options.page,
          record: options.record?.[0],
          deleted: options.deleted,
          cursor: options.cursor,
        }),
      );
    case 'page answer': {
      if (options.restore) return wrap(await api.restorePageSubmission(first()));
      if (!options.delete) return wrap(await api.pageSubmission(first()));
      const deleted = await api.deletePageSubmission(first());
      return wrap({ ...deleted, undo: undoCommand(`page answer ${deleted.id} --restore`) });
    }
    case 'whatsapp chats':
      return wrap(
        await api.whatsAppChats({
          search: options.query,
          object: options.object,
          unmatched: options.unmatched,
          record: options.record?.[0],
          number: options.number,
          ...(options.cursor ? { cursor: options.cursor } : {}),
        }),
      );
    case 'whatsapp chat':
      return wrap(
        await api.whatsAppChat(first(), options.cursor ? { cursor: options.cursor } : {}),
      );
    case 'whatsapp page':
      return wrap(args[0] ? await api.setWhatsAppPage(args[0] === 'on') : await api.whatsAppPage());
    case 'build prepare': {
      const result = await api.prepareBuild(await readInput<PrepareBuildInput>());
      if (!result.ok) return { data: result, exit: 1 };
      return previewOrLink(result, { screen: command, target: result.draftId });
    }
    case 'build status':
      return done({ draftId: first(), ...(await api.buildStatus(first())) });
    case 'use':
      first();
      await locked(server, () =>
        updateCredentials((file) => {
          const saved = file.servers[server];
          if (!saved) throw new LoginRequired();
          saved.workspace = workspace.id;
        }),
      );
      return wrap({ selected: true });
    case 'mcp-address':
      return wrap({ url: pinnedMcpAddress(server, workspace.id) });
    case 'agent chat': {
      const json = options.json === true || !process.stdout.isTTY;
      const chatId = args[0] ?? (await api.createAgentChat(undefined, 'cli')).id;
      const io = {
        write: (text: string) => process.stdout.write(text),
        color: process.stdout.isTTY && !process.env.NO_COLOR,
        ...(json && options.message
          ? { json: (chunk: unknown) => console.log(JSON.stringify(chunk)) }
          : {}),
      };
      if (options.message) {
        const result = await sendMessage(api, chatId, options.message, io);
        if (result.status === 'refused_to_start') {
          return {
            data: {
              workspace,
              chat: chatId,
              error: result.code,
              message: startFailure(result.code ?? ''),
            },
            exit: 1,
          };
        }
        return json
          ? {
              data: { workspace, chat: chatId, status: result.status, code: result.code },
              exit: result.status === 'completed' ? 0 : 1,
            }
          : { data: undefined, exit: result.status === 'completed' ? 0 : 1 };
      }
      if (!process.stdin.isTTY)
        throw new Usage('Give --message <text>, or run agent chat in a terminal.');
      return { data: undefined, exit: await interactiveChat(api, chatId, io) };
    }
    case 'workspace rename':
      return wrap(await api.renameWorkspace(workspace.id, first()));
    case 'workspace delete':
      first();
      return wrap(await api.deleteWorkspace(workspace.id, workspace.name));
    case 'members':
      return wrap(await api.members(workspace.id));
    case 'keys':
      return wrap(await api.keys(workspace.id));
    case 'key create':
      return wrap(await api.createKey(workspace.id, first(), required(options.access, '--access')));
    case 'key revoke':
      await api.revokeKey(workspace.id, first());
      return wrap({ revoked: first() });
    case 'connections':
      return wrap(await api.connections(workspace.id));
    case 'disconnect':
      await api.disconnect(first(), workspace.id);
      return wrap({ disconnected: first() });
    case 'duplicates merge':
      return wrap(await api.mergeSuggestion(first(), required(options.keep, '--keep')));
    case 'duplicates dismiss':
      return wrap(await api.dismissMergeSuggestion(first()));
    case 'pending accept':
      return wrap(await api.decideAssertion(first(), 'accept'));
    case 'pending reject':
      return wrap(await api.decideAssertion(first(), 'reject'));
    case 'schema-changes':
      return wrap(await api.schemaChanges());
    case 'templates':
      return wrap(await api.templates());
    case 'template apply':
      return wrap(await api.applyTemplate(first()));
    case 'schema-changes propose': {
      const input = await readInput<{
        operations: Parameters<typeof api.proposeSchemaChange>[0];
        reason?: string;
        workspaceBindings?: Parameters<typeof api.proposeSchemaChange>[2];
      }>();
      const result = await api.proposeSchemaChange(
        input.operations,
        input.reason,
        input.workspaceBindings,
      );
      return { data: { workspace, result }, ...(result.status === 'failed' ? { exit: 1 } : {}) };
    }
    case 'schema-changes approve':
    case 'schema-changes reject': {
      const result = await api.decideSchemaChange(
        first(),
        command.endsWith('approve') ? 'approve' : 'reject',
      );
      return { data: { workspace, result }, ...(result.status === 'failed' ? { exit: 1 } : {}) };
    }
    case 'extensions':
      return wrap(await api.extensions());
    case 'extension show':
      return wrap(await api.extension(first()));
    case 'extension address':
      return wrap(await api.checkInboxAddress(args[0]));
    case 'extension enable':
      return direct
        ? wrap(await api.enableExtension(first()))
        : waiting(await api.requestAction('enable extension', first()));
    case 'extension settings': {
      const { settings, settingsRevision } = await api.extension(first());
      return wrap(
        await api.updateExtensionSettings(first(), {
          expectedRevision: settingsRevision,
          settings: { ...settings, ...(await readInput<typeof settings>()) },
        }),
      );
    }
    case 'extension disable':
      return wrap(await api.disableExtension(first()));
    case 'extension remove':
      // Its data goes for good, so the person approves it even when the login acts for them.
      return options.approval || unattended
        ? wrap(await api.uninstallExtension(first()))
        : waiting(await api.requestAction('remove extension', first()));
    case 'extension install': {
      const name = first();
      const catalog = await api.extensionCatalog();
      const release = catalog.releases.find(
        ({ manifest }) =>
          manifest.universalId === name || manifest.name.toLowerCase() === name.toLowerCase(),
      );
      if (!release) throw new Usage('This extension is not in the workspace catalog.');
      if (direct && !options.remote) {
        const input = {
          settings: {},
          ...(await readInput<Partial<Parameters<typeof api.previewExtension>[0]>>({})),
          registrationId: release.manifest.universalId,
          version: release.manifest.version,
        };
        const preview = await api.previewExtension(input);
        return wrap({
          preview,
          installation: await api.installExtension(
            { ...input, planDigest: preview.planDigest },
            options['idempotency-key'] ?? randomUUID(),
          ),
        });
      }
      return waiting({
        url: await screenLink(
          'extension install',
          release.manifest.universalId,
          ctx.workspacePage(
            workspace,
            `extensions/new/${encodeURIComponent(release.manifest.universalId)}`,
          ),
        ),
      });
    }
    case 'extension configure':
      return waiting({ url: await screenLink(command, first(), extensionPath('/bindings')) });
    case 'extension upgrade':
      if (direct && !options.remote) {
        const { availableUpgrade: upgrade } = await api.extension(first());
        if (!upgrade) throw new Usage('No update waits for this extension.');
        return wrap(
          await api.upgradeExtension(first(), {
            ...(await readInput<object>({})),
            releaseDigest: upgrade.digest,
          }),
        );
      }
      return waiting({ url: await screenLink(command, first(), extensionPath('/upgrade')) });
    case 'automation list':
      return wrap(
        await api.listAutomations({
          filter: automationFilter.optional().parse(options.filter),
          q: options.query,
          cursor: options.cursor,
        }),
      );
    case 'automation show': {
      const [kind, id] = first().split(':');
      const target = automationRef.safeParse({ kind, id });
      if (!target.success) throw new Usage('Use an exact kind:id reference from automation list.');
      return wrap(await api.getAutomation(target.data, { cursor: options.cursor }));
    }
    case 'automation conversations':
      return wrap(
        await api.automationConversations(first().split(':').at(-1) ?? '', {
          channel: automationChannel.optional().parse(options.channel),
          cursor: options.cursor,
        }),
      );
    case 'voice-agent numbers':
      return wrap(await api.voiceNumbers());
    case 'voice-agent line': {
      const agentId = first() === 'none' ? null : first();
      if (!options.number) {
        if (!agentId) throw new Usage('Give --number <number> to stop answering it.');
        return wrap(
          await api.setVoiceLine({
            kind: 'web_link',
            agentId,
            ...(options['remove-link'] ? { removeLineId: options['remove-link'] } : {}),
          }),
        );
      }
      const { numbers } = await api.voiceNumbers();
      const number = numbers.find((n) => n.id === options.number || n.number === options.number);
      if (!number)
        throw new Usage(
          'This workspace does not have that number. Run retainer voice-agent numbers.',
        );
      return wrap(await api.setVoiceLine({ kind: 'phone', numberId: number.id, agentId }));
    }
    case 'automation capabilities':
      return wrap(await api.automationCapabilities());
    case 'automation changes':
      return wrap(await api.agentChanges());
    case 'automation status': {
      return automationResult(await api.getAutomationStatus(first()));
    }
    case 'automation change':
    case 'automation prepare':
    case 'automation preview': {
      const input = await readInput<Record<string, unknown>>();
      const flag = options['idempotency-key'];
      if (flag !== undefined && input.idempotencyKey !== undefined && input.idempotencyKey !== flag)
        throw new Usage('Use the same idempotency key in the file and flag.');
      const payload = flag === undefined ? input : { ...input, idempotencyKey: flag };
      if (command === 'automation change' || command === 'automation prepare') {
        let result =
          command === 'automation change'
            ? await api.requestAutomationChange(automationChangeInput.parse(payload))
            : await api.prepareAutomation(automationPrepareInput.parse(payload));
        if (options.remote || unattended) {
          const deadline = Date.now() + 60_000;
          while (result.steps.some((step) => step.state === 'checking') && Date.now() < deadline) {
            await delay(1000);
            result = await api.getAutomationStatus(result.requestId);
          }
        }
        return automationResult(result);
      }
      // Nothing is saved, so there is no key to repeat.
      if (!args[0]) return wrap(await api.testAutomationVoice(automationVoiceTest.parse(input)));
      return wrap(await api.previewAutomation(first(), automationPreviewInput.parse(payload)));
    }
    case 'jobs':
      return wrap(
        await api.jobs({
          cursor: options.cursor,
          planId: options.plan,
          focusRecordId: options.record?.[0],
          state: jobState.optional().parse(options.state),
          ...(options.failing && { failing: true }),
        }),
      );
    case 'job-plans':
      return wrap(await api.jobPlans({ cursor: options.cursor }));
    case 'job capabilities':
      return wrap(await api.jobCapabilities());
    case 'job show':
      return wrap(await api.job(first()));
    case 'job runs':
      return wrap(await api.jobRuns(first(), { cursor: options.cursor }));
    case 'job actions':
      return wrap(await api.jobActions(first(), { cursor: options.cursor }));
    case 'job record-actions':
      return wrap(await api.jobRecordActions(first()));
    case 'job bulk-prepare': {
      if (options.remote && !unattended) required(options.reason, '--reason');
      const review = await api.stageJobBulkReview(first(), await readInput());
      if (unattended) return wrap(await api.startUnattendedBulkReview(first(), review.reviewId));
      return waiting({
        ...review,
        url: await screenLink(command, first(), new URL(review.path, server).toString(), {
          review: review.reviewId,
        }),
      });
    }
    case 'job stop':
      return wrap(await api.stopJob(first()));
    case 'job retry':
      return wrap(await api.retryJob(first()));
    case 'job note':
      return wrap(
        await api.deliverToJob(
          first(),
          required(options.message, '--message <text>'),
          jobRequestKey(),
        ),
      );
    case 'job-plan show':
      return wrap(
        options['for-edit']
          ? await api.jobPlanForEdit(first(), options.draft)
          : await api.jobPlan(first()),
      );
    case 'job-plan prepare':
    case 'job-plan draft-status': {
      const draft =
        command === 'job-plan prepare'
          ? await api.prepareJobDraft(await readInput(), options['idempotency-key'])
          : await api.jobDraftStatus(first());
      return done({
        ...draft,
        reviewUrl: draft.reviewUrl ?? new URL(draft.reviewPath, server).href,
      });
    }
    case 'job-plan preview':
      return wrap(await api.previewJob(first(), jobVersion(), await readInput()));
    case 'job-plan preview-status':
      return wrap(await api.jobPreview(first(), jobVersion(), required(args[2], '<preview>')));
    case 'job-plan approve':
    case 'job-plan withdraw':
      return waiting({
        url: await screenLink(
          command,
          first(),
          ctx.workspacePage(
            workspace,
            `jobs/plans/${encodeURIComponent(first())}?version=${encodeURIComponent(jobVersion())}`,
          ),
          { version: jobVersion() },
        ),
        versionId: jobVersion(),
      });
    case 'job-plan pause':
    case 'job-plan resume': {
      const version = required(options['expected-version'], '--expected-version <version>');
      return wrap(
        command === 'job-plan pause'
          ? await api.pauseJobPlan(first(), version)
          : await api.resumeJobPlan(first(), version),
      );
    }
    case 'job-plan stop-all':
    case 'job-plan retry-all': {
      const version = required(options['expected-version'], '--expected-version <version>');
      return wrap(
        command === 'job-plan stop-all'
          ? await api.stopJobPlanJobs(first(), version)
          : await api.retryJobPlanJobs(first(), version),
      );
    }
    case 'job-plan stats':
      return wrap(await api.jobPlanStats(first()));
    case 'job-plan sweeps':
      return wrap(await api.jobPlanSweeps(first()));
    case 'job-plan trigger-preview': {
      const parsed = jobTriggerPreviewInput.safeParse(await readInput());
      if (!parsed.success) throw new Usage('Give the trigger as {"source": {...}}.');
      return wrap(await api.previewJobTrigger(first(), parsed.data.source));
    }
    case 'job-plan run-now':
      return wrap(await api.runJobScheduleNow(first(), await readInput(), jobRequestKey()));
    case 'job-plan held':
      return wrap(await api.releaseHeldJobs(first(), await readInput()));
    case 'job-plan archive':
      return direct
        ? wrap(await api.archiveJobPlan(first()))
        : waiting(await api.requestAction('archive job plan', first()));
    case 'agents':
      return wrap(
        await api.agents({
          ...filters(agentFilterSchema, { objectType: options['object-type'] }),
          cursor: options.cursor,
        }),
      );
    case 'agent show':
      return wrap(await api.agent(first()));
    case 'agent capabilities':
      return wrap(await api.agentCapabilities());
    case 'agent version':
      return wrap(await api.agentVersion(first(), required(args[1], '<version>')));
    case 'agent versions':
      return wrap(await api.agentVersions(first(), { cursor: options.cursor }));
    case 'agent test':
      return wrap(
        await api.testAgent(first(), {
          ...(await readInput<TestAgentInput>()),
          idempotencyKey: jobRequestKey(),
        }),
      );
    case 'agent conversations':
      return wrap(
        await api.agentConversations(first(), {
          ...filters(agentConversationFilterSchema, {
            assignment: options.assignment,
            channel: options.channel,
          }),
          cursor: options.cursor,
        }),
      );
    case 'agent conversation':
      return wrap(
        await api.agentConversation(first(), required(args[1], '<key>'), {
          cursor: options.cursor,
        }),
      );
    case 'agent triggers':
      return wrap(await api.agentTriggerActivity(first(), { cursor: options.cursor }));
    case 'agent create':
      return wrap(await api.createAgent(await readInput()));
    case 'agent save':
      return wrap(await api.saveAgentVersion(first(), await readInput()));
    case 'agent restore':
      return wrap(await api.restoreAgentVersion(first(), required(args[1], '<version>')));
    case 'agent on':
      return wrap(await api.setAgentState(first(), 'on'));
    case 'agent pause':
      return wrap(await api.setAgentState(first(), 'paused'));
    case 'agent archive':
      return wrap(await api.setAgentState(first(), 'archived'));
    case 'agent start':
      return wrap(
        await api.startAssignment(first(), {
          ...(await readInput<StartAssignmentInput>()),
          idempotencyKey: jobRequestKey(),
        }),
      );
    case 'agent message':
    case 'assignment message': {
      const message = {
        text: required(options.message, '--message <text>'),
        idempotencyKey: jobRequestKey(),
      };
      return wrap(
        command === 'agent message'
          ? await api.messageAgent(first(), message)
          : await api.messageAssignment(first(), message),
      );
    }
    case 'agent updates':
      return wrap(await api.agentUpdates({ agent: args[0], cursor: options.cursor }));
    case 'assignments':
      return wrap(
        await api.assignments({
          ...filters(assignmentFilterSchema, {
            agent: args[0],
            about: options.about,
            attention: options.attention,
            kind: options.kind,
            state: options.state,
          }),
          cursor: options.cursor,
        }),
      );
    case 'assignment show':
      return wrap(await api.assignment(first()));
    case 'assignment runs':
      return wrap(await api.assignmentRuns(first(), { cursor: options.cursor }));
    case 'assignment actions':
      return wrap(await api.assignmentActions(first(), { cursor: options.cursor }));
    case 'assignment answer':
      return wrap(
        await api.answerAssignmentQuestion(
          first(),
          required(args[1], '<question>'),
          options.option
            ? { option: options.option }
            : { text: required(options.message, '--message <text>') },
        ),
      );
    case 'assignment resolve':
      return wrap(
        await api.resolveAssignmentAction(first(), required(args[1], '<action>'), {
          outcome: resolveActionSchema.shape.outcome.parse(options.outcome),
          ...(options.message && { note: options.message }),
        }),
      );
    case 'assignment stop':
      return wrap(await api.stopAssignment(first()));
    default:
      throw new Usage('Use retainer --help to choose a command.');
  }
}

const help = () => ({
  usage:
    'retainer <command> [--server <url>] [--workspace <slug|id>] [--remote --reason <text>] [--json]',
  commands: commands.map(([command, args, target, example]) => ({
    command,
    args,
    target,
    example: `retainer ${example}`,
  })),
});
const reviewFields = new Set(['access', 'newPower', 'match', 'hear', 'change']);

function displayResult(value: unknown, field?: string): unknown {
  if (Array.isArray(value))
    return value.map((item) =>
      field &&
      reviewFields.has(field) &&
      item &&
      typeof item === 'object' &&
      'text' in item &&
      ('kind' in item || 'code' in item || 'fieldId' in item)
        ? item.text
        : displayResult(item),
    );
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, displayResult(item, key)]),
    );
  return value;
}

function print(result: unknown, json: boolean) {
  if (json) console.log(JSON.stringify(result));
  else if (result && typeof result === 'object' && 'usage' in result) {
    const description = result as ReturnType<typeof help>;
    console.log(description.usage);
    for (const item of description.commands) {
      console.log(`\n  ${item.command} ${item.args}\n    ${item.target}\n    ${item.example}`);
    }
  } else if (result && typeof result === 'object') {
    console.table(
      Object.fromEntries(
        Object.entries(result).map(([key, value]) => [
          key,
          typeof value === 'object' ? JSON.stringify(displayResult(value, key), null, 2) : value,
        ]),
      ),
    );
  } else console.log(result);
}

async function main(argv: string[]) {
  let json = !process.stdout.isTTY || argv.includes('--json');
  let ctx: CommandContext | undefined;
  let command = '';
  try {
    const parsed = parse(argv);
    json ||= parsed.values.json === true;
    if (parsed.values.help) {
      print(help(), json);
      return 0;
    }
    const [group, subcommand, ...tail] = parsed.positionals;
    const twoWords = `${group} ${subcommand}`;
    const pair = commands.some(([name]) => name === twoWords);
    command = pair ? twoWords : (group ?? '');
    if (!commands.some(([name]) => name === command))
      throw new Usage('Choose a command with retainer --help.');
    const file = await credentials();
    const server = serverOrigin(
      parsed.values.server ??
        process.env.RETAINER_URL ??
        file.lastServer ??
        'https://retainer.tamloot.cc',
    );
    ctx = new CommandContext(server, parsed.values, file.servers[server]?.workspace);
    const args = pair ? tail : parsed.positionals.slice(1);
    validateArguments(command, args, parsed.values);
    const result = await execute(ctx, command, args);
    if (result.data !== undefined) print(result.data, json);
    return result.exit ?? 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The command failed.';
    if (error instanceof KeyMode) {
      print({ error: 'key_mode', message, next: 'retainer-ops --help' }, json);
      return 1;
    }
    if (error instanceof RetainerUnsupportedFeatureError) {
      print({ error: error.code, message, feature: error.feature }, json);
      return 1;
    }
    if (
      error instanceof RetainerApiError &&
      error.status === 404 &&
      /^(?:agents|agent (?!chat)|assignment)/.test(command) &&
      error.message.startsWith('no route for ')
    ) {
      print(
        {
          error: 'unsupported_feature',
          message:
            'Agents are off on this server. Its operator turns them on with RETAINER_AGENTS=true.',
          feature: 'agents',
        },
        json,
      );
      return 1;
    }
    if (error instanceof RetainerApiError && error.code === 'person_required' && error.details) {
      // The reason and who decides, with a page that waits for them when there is one.
      print({ ...error.details, message }, json);
      return 6;
    }
    const loginNeeded =
      error instanceof LoginRequired ||
      (unauthorized(error) && ctx !== undefined && (await loginRefused(ctx)));
    const usage =
      error instanceof Usage ||
      error instanceof PageFolderError ||
      (error instanceof Error &&
        'code' in error &&
        String(error.code).startsWith('ERR_PARSE_ARGS'));
    const elevation = error instanceof RetainerApiError && error.code === 'elevation_required';
    const next =
      loginNeeded || command === 'login'
        ? `retainer login${ctx ? ` --server ${quote(ctx.server)}` : ''}`
        : elevation && ctx?.target
          ? `retainer elevate --${ctx.target.type} ${quote(ctx.target.selector)} --reason ${quote(command)}`
          : 'retainer --help';
    print(
      {
        error: loginNeeded
          ? 'not_logged_in'
          : usage
            ? 'invalid_usage'
            : error instanceof RetainerApiError
              ? error.code
              : 'request_failed',
        message,
        ...(error instanceof RetainerApiError ? { details: error.details } : {}),
        next,
      },
      json,
    );
    return loginNeeded ? 3 : usage ? 2 : elevation ? 4 : 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
