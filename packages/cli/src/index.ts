#!/usr/bin/env node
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
} from '@retainer/sdk';
import {
  enrollmentInputSchema,
  jobState,
  jobTriggerPreviewInput,
  pinnedMcpAddress,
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
import { credentials, locked, loginFile, readJson, updateCredentials } from './store.js';
import { approvalExit } from './wait.js';

type Command = (typeof commandGroups)[number]['commands'][number];
const commands = commandGroups.flatMap<Command>(({ commands }) => commands);

const noArguments = new Set([
  'login',
  'logout',
  'whoami',
  'elevate',
  'workspaces',
  'members',
  'invitations',
  'keys',
  'connections',
  'review',
  'schema-changes',
  'extensions',
  'routines',
  'jobs',
  'job-plans',
  'job-plan prepare',
  'job capabilities',
  'build prepare',
  'enrollment list',
  'schema',
  'dashboards',
  'events query',
  'event log',
  'records delete-impact',
  'routine capabilities',
  'routine validate',
  'routine preview',
  'routine propose',
]);
const twoArguments = new Set([
  'role',
  'routine run-show',
  'record merge',
  'job-plan preview',
  'job-plan approve',
  'job-plan withdraw',
  'routine approve',
  'routine reject',
]);
const fileCommands = new Set([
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
  'routine validate',
  'routine preview',
  'routine propose',
]);

const idempotentJobs = new Set(['job note', 'job-plan run-now']);

function validateArguments(command: string, args: string[], options: Options) {
  const expected =
    command === 'job-plan preview-status'
      ? 3
      : noArguments.has(command)
        ? 0
        : twoArguments.has(command)
          ? 2
          : 1;
  const optional = command === 'mcp-address' || command === 'agent chat' || command === 'guide';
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
  if (idempotentJobs.has(command)) required(options['idempotency-key'], '--idempotency-key <key>');
  if (
    options.remote &&
    !options.execute &&
    ['build prepare', 'routine run', 'enrollment start'].includes(command)
  )
    required(options.reason, '--reason');
  if (options.draft && (command !== 'job-plan show' || !options['for-edit']))
    throw new Usage('--draft requires job-plan show --for-edit.');
  if (options['for-edit'] && command !== 'job-plan show')
    throw new Usage('--for-edit applies to job-plan show.');
  if (command === 'job note') required(options.message, '--message <text>');
  if (
    command === 'job-plan pause' ||
    command === 'job-plan resume' ||
    command === 'job-plan stop-all' ||
    command === 'job-plan retry-all'
  )
    required(options['expected-version'], '--expected-version <version>');
  if (command === 'jobs' && !jobState.optional().safeParse(options.state).success)
    throw new Usage(`Choose a job state from ${jobState.options.join(', ')}.`);
  if (command === 'jobs' && (options.record?.length ?? 0) > 1)
    throw new Usage('Give one --record <id>.');
  if (command === 'records delete-impact' && !options.record?.length)
    throw new Usage('Give at least one --record <id>.');
  if (
    command === 'enrollment list' &&
    Number(!!options.routine) + (options.record?.length ?? 0) !== 1
  )
    throw new Usage('Give one --routine or --record.');
  if (options.execute && command !== 'routine run' && command !== 'enrollment start')
    throw new Usage('--execute applies to routine run and enrollment start.');
  if (command === 'routine run' || command === 'enrollment start') {
    if (!options.record?.length) throw new Usage('Give at least one --record <id>.');
    if (command === 'enrollment start') required(options.file, '--file <path|->');
    if (options.execute) {
      required(options['expected-version'], '--expected-version <id>');
      required(options['idempotency-key'], '--idempotency-key <key>');
    } else if (options['expected-version'] || options['idempotency-key']) {
      throw new Usage('Version and idempotency options require --execute.');
    }
  }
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
      routine: { type: 'string' },
      execute: { type: 'boolean' },
      plan: { type: 'string' },
      'for-edit': { type: 'boolean' },
      draft: { type: 'string' },
      state: { type: 'string' },
      after: { type: 'string' },
      cursor: { type: 'string' },
      'expected-version': { type: 'string' },
      'idempotency-key': { type: 'string' },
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
function required(value: string | undefined, name: string) {
  if (!value) throw new Usage(`Give ${name}.`);
  return value;
}
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

async function jsonInput(path: string): Promise<unknown> {
  const source = path === '-' ? await text(process.stdin) : await readFile(path, 'utf8');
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
    const all = (await this.account()).organizations.flatMap(({ workspaces }) => workspaces);
    const workspace = all.find((w) => w.id === name || w.slug === name);
    if (!workspace)
      throw new Usage(`Workspace "${name}" is not available. Run retainer workspaces.`);
    if (flag && flag !== workspace.id && flag !== workspace.slug)
      throw new Usage('The workspace argument and --workspace refer to different targets.');
    this.target = { type: 'workspace', selector: workspace.slug };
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
    const [assertion, schemaChange, routine, extension, deletionRequest] = await Promise.all([
      tryRead(() => api.assertion(id ?? '')),
      tryRead(() => api.schemaChange(id ?? '')),
      tryRead(() => api.routine(id ?? '')),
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
          : new URL(
              `/app/deletion-requests/${workspace.id}/${deletionRequest.id}`,
              ctx.server,
            ).toString(),
      };
    if (schemaChange || routine || extension)
      return { workspace, schemaChange, routine, extension };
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
          url: ctx.options.remote
            ? await remoteUrl(api, ctx.options, { screen: 'review', target: question.job.id })
            : ctx.workspacePage(workspace, `jobs/${question.job.id}`),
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
        const [inbox, schemaChanges, routines, extensions] = await Promise.all([
          inboxPages(api),
          proposedChanges(api),
          api.routines().catch((error: unknown) => {
            if (error instanceof RetainerApiError && error.status === 404) return { routines: [] };
            throw error;
          }),
          api.extensions(),
        ]);
        return {
          workspace,
          inbox,
          schemaChanges,
          routines: routines.routines.filter((routine) => routine.proposals > 0),
          extensions: extensions.installations,
          ...(inbox.jobQuestions ? { jobPlansUrl: ctx.workspacePage(workspace, 'jobs') } : {}),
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
      const organization = options.org ? await ctx.organization() : null;
      const workspace = organization ? null : await ctx.workspace();
      const target = organization
        ? { organizationId: organization.id }
        : { workspaceId: workspace?.id ?? '' };
      const api = await ctx.client(workspace ?? undefined);
      if (options.end) {
        const approvals = ((await ctx.account()).elevations ?? []).filter((e) =>
          'organizationId' in target
            ? e.organizationId === target.organizationId
            : e.workspaceId === target.workspaceId,
        );
        await Promise.all(approvals.map((e) => api.endElevation(e.id)));
        return done({ ...target, ended: approvals.map((e) => e.id) });
      }
      const unattended = options['dangerously-skip-permissions'];
      const maximum = unattended ? 720 : 60;
      const minutes = options.minutes === undefined ? undefined : Number(options.minutes);
      if (minutes !== undefined && (!Number.isInteger(minutes) || minutes < 1 || minutes > maximum))
        throw new Usage(`--minutes must be an integer from 1 to ${maximum}.`);
      return waiting(
        await api.startElevation({
          ...(unattended ? { unattended } : {}),
          ...target,
          ...(minutes ? { minutes } : {}),
          ...(options.reason ? { reason: options.reason } : {}),
        }),
      );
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
  const unattended = unattendedIn(await ctx.account(), workspace.id);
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
  /** The preview itself, or with --remote, the preview and the emailed link to review it. */
  const previewOrLink = async (preview: object, screen: RemoteScreen) => {
    if (!options.remote) return done(preview);
    const url = await remoteUrl(api, options, screen);
    return waiting({ ...preview, previewUrl: url, url });
  };
  const extensionPath = (suffix: string) =>
    ctx.workspacePage(workspace, `extensions/${encodeURIComponent(first())}${suffix}`);
  const jobVersion = () => required(args[1], '<version>');
  const jobRequestKey = () => required(options['idempotency-key'], '--idempotency-key <key>');
  const routinePath = () => ctx.workspacePage(workspace, `routines/${encodeURIComponent(first())}`);
  switch (command) {
    case 'schema':
      return wrap(await api.schema());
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
    case 'dashboards':
      return wrap(await api.dashboards());
    case 'dashboard show':
      return wrap(await api.dashboard(first()));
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
    case 'extension enable':
      return options.approval || unattended
        ? wrap(await api.enableExtension(first()))
        : waiting(await api.requestAction('enable extension', first()));
    case 'routine archive':
      return options.approval || unattended
        ? wrap(await api.setRoutineState(first(), 'archive'))
        : waiting(await api.requestAction('archive routine', first()));
    case 'extension disable':
      return wrap(await api.disableExtension(first()));
    case 'extension remove':
      return wrap(await api.uninstallExtension(first()));
    case 'extension install': {
      const name = first();
      const catalog = await api.extensionCatalog();
      const release = catalog.releases.find(
        ({ manifest }) =>
          manifest.universalId === name || manifest.name.toLowerCase() === name.toLowerCase(),
      );
      if (!release) throw new Usage('This extension is not in the workspace catalog.');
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
      return waiting({ url: await screenLink(command, first(), extensionPath('/upgrade')) });
    case 'jobs':
      return wrap(
        await api.jobs({
          cursor: options.cursor,
          planId: options.plan,
          focusRecordId: options.record?.[0],
          state: jobState.optional().parse(options.state),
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
      if (command === 'job-plan approve' && unattended) {
        const plan = await api.jobPlan(first()).catch((error) => {
          if (error instanceof RetainerApiError && error.status === 404) return undefined;
          throw error;
        });
        return wrap(
          await api.approveJobPlanVersion(first(), jobVersion(), plan?.activeVersionId ?? null),
        );
      }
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
      return options.approval || unattended
        ? wrap(await api.archiveJobPlan(first()))
        : waiting(await api.requestAction('archive job plan', first()));
    case 'routines':
      return wrap(await api.routines());
    case 'routine capabilities':
      return wrap(await api.routineCapabilities());
    case 'routine validate':
      return wrap(await api.validateRoutine(await readInput(), 0));
    case 'routine check-status':
      return wrap(await api.routineJob(first()));
    case 'routine preview':
      return wrap(await api.previewRoutine(await readInput()));
    case 'routine preview-status':
      return wrap(await api.routinePreview(first()));
    case 'routine propose':
      return wrap(await api.proposeRoutine(await readInput()));
    case 'routine show':
      return wrap(await api.routine(first()));
    case 'routine run-show':
      return wrap(await api.routineRun(first(), required(args[1], '<run>')));
    case 'routine run':
    case 'enrollment start': {
      const recordIds = options.record ?? [];
      const reviewed = options.execute
        ? {
            expectedVersionId: required(options['expected-version'], '--expected-version <id>'),
            actionId: required(options['idempotency-key'], '--idempotency-key <key>'),
          }
        : undefined;
      if (command === 'routine run') {
        if (reviewed) return wrap(await api.runRoutine(first(), recordIds, reviewed));
        const preview = await api.prepareRoutineRun(first(), recordIds);
        return previewOrLink(preview, { screen: command, target: preview.actionId });
      }
      const parsed = enrollmentInputSchema.safeParse(await readInput());
      if (!parsed.success) throw new Usage('Give enrollment input as a JSON object.');
      if (reviewed)
        return wrap(
          await api.startEnrollment(
            first(),
            { recordIds, input: parsed.data, expectedVersionId: reviewed.expectedVersionId },
            reviewed.actionId,
          ),
        );
      const preview = await api.prepareEnrollment(first(), recordIds, parsed.data);
      return previewOrLink(preview, { screen: command, target: preview.actionId });
    }
    case 'enrollment list':
      return wrap(
        options.routine
          ? await api.routineEnrollments(options.routine)
          : await api.recordEnrollments(required(options.record?.[0], '--record <id>')),
      );
    case 'enrollment show':
      return wrap(await api.enrollment(first()));
    case 'enrollment stop':
      return wrap(await api.stopEnrollment(first()));
    case 'routine approve': {
      const version = required(args[1], 'the version');
      return waiting({
        url: await screenLink(
          command,
          first(),
          `${routinePath()}?version=${encodeURIComponent(version)}`,
          { version },
        ),
      });
    }
    case 'routine reject': {
      const requested = required(args[1], 'the version');
      const version = /^\d+$/.test(requested)
        ? (await api.routine(first())).versions.find((v) => v.number === Number(requested))?.id
        : requested;
      return wrap(
        await api.decideRoutineVersion(
          first(),
          required(version, 'a version available for review'),
          'reject',
        ),
      );
    }
    case 'routine pause':
      return wrap(await api.setRoutineState(first(), 'pause'));
    case 'routine resume':
      try {
        return wrap(await api.setRoutineState(first(), 'resume'));
      } catch (error) {
        if (error instanceof RetainerApiError && error.code === 'approval_required')
          return waiting({ url: await screenLink('routine approve', first(), routinePath()) });
        throw error;
      }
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
          typeof value === 'object' ? JSON.stringify(value, null, 2) : value,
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
    if (
      error instanceof RetainerApiError &&
      error.code === 'confirmation_required' &&
      error.details
    ) {
      const { id, url, expiresAt } = error.details;
      print({ id, url, expiresAt }, json);
      return 6;
    }
    const loginNeeded =
      error instanceof LoginRequired ||
      (unauthorized(error) && ctx !== undefined && (await loginRefused(ctx)));
    const usage =
      error instanceof Usage ||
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
