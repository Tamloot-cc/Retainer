import { randomUUID } from 'node:crypto';
import {
  BASE_SYSTEM_PROMPT,
  createMastraStore,
  MAX_MESSAGE_CHARS,
  type MastraStoreHandle,
  RETAINER_WRITE_TOOL_NAMES,
  readChatMessages,
  SUGGESTED_REPLIES_PROMPT,
  type TurnEnding,
  withTurnEndings,
} from '@retainer/agent';
import {
  AGENT_TASK_ERROR_CODES,
  AGENT_TASK_LIMITS,
  GOOGLE_CALENDAR_REGISTRATION_ID,
} from '@retainer/shared';
import { z } from 'zod';
import {
  type AgentAccess,
  agentAccessOf,
  agentAccessSchema,
  agentCaller,
} from '../agent-runtime/access.js';
import { eraseAgentContent } from '../agent-runtime/erasure.js';
import {
  admitJobAgentParent,
  jobAgentFenced,
  jobAgentParentForSession,
} from '../agent-runtime/job-tasks.js';
import {
  completeTask,
  leaseTask,
  lockTaskForEnding,
  type TaskRow,
  taskDeadline,
  taskFirstMessage,
} from '../agent-runtime/tasks.js';
import {
  isRuntimeCredential,
  JOB_TOKEN_PREFIX,
  mintToken,
  parseToken,
  STREAM_TOKEN_PREFIX,
  secretMatches,
  WHATSAPP_JOB_PREFIX,
} from '../agent-runtime/tokens.js';
import {
  admitAgentTurn,
  CLOSE_STATUSES,
  claimTurn,
  closeTurn,
  GRACE_MS,
  lockSession,
  turnCancelled,
  turnState,
  turnTokenWorkspace,
  type VerifiedTurn,
  verifyTurnToken,
} from '../agent-runtime/turns.js';
import { lockWhatsAppLink } from '../agent-runtime/whatsapp.js';
import type { AgentBinding, Caller } from '../caller.js';
import { cancelTurn } from '../db/agent-cancellation.js';
import { automationDecisionAudience } from '../db/automation-decisions.js';
import { recheckElevation } from '../db/cli.js';
import type { Sql } from '../db/client.js';
import { admitStaff, staffAccessLost, staffIdentity, staffOwner } from '../db/platform-admin.js';
import type { WorkspaceSettings } from '../db/schema.js';
import { inWorkspace, jsonValue, lockMemberShared, type Tx } from '../db/tx.js';
import { AppError, forbidden, notFound } from '../errors.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import type { ExtensionQueue } from '../extension-runtime/queue.js';
import { installedTools, memberSendTool } from '../extensions/tools.js';
import { requestHash } from '../idempotency.js';
import { jobCliIdentity } from '../job-runtime/cli-access.js';
import { lockPerson, recheckBrowserWrite } from '../memory/profiles.js';
import { chatPage, lockPage } from '../pages/service.js';
import { getSchema } from '../schema/compiled.js';
import { chatContext, datePart, workspaceDate } from './context.js';
import {
  CHAT_LIMITS,
  type ExtensionToolRef,
  pinnedTools,
  pinsBuilds,
  pinsJobAuthoring,
  pinsJobBatchReview,
  pinsJobs,
  pinsPages,
  pinsReactions,
  type RetainerToolHost,
  type RetainerToolResult,
} from './tools.js';
import type { WhatsAppTransport } from './whatsapp-provider.js';
import { REACT_TOOL, reactionEmoji, reactionInput, reactionTool } from './whatsapp-reaction.js';

/** The largest stream body the API's forward reads (§6.1). */
export { MAX_STREAM_BODY_BYTES } from '@retainer/agent';

/** A stream token's life (agent spec §6.1, §7.3). */
const STREAM_TOKEN_MS = 15 * 60_000;
/** How long an extension tool's job may take (§8.1); never past the turn's deadline. */
const EXTENSION_CALL_MS = 5 * 60_000;
/**
 * How long one tool request waits for an extension job before answering
 * `pending`, inside API Gateway's 29 seconds. The runtime asks again with the
 * same tool call ID, which finds the same job.
 */
const EXTENSION_WAIT_MS = 20_000;
/** The model every agent session runs on (§3.4), for usage rows without one. */
const AGENT_MODEL = 'claude-sonnet-5-6';
const TITLE_LENGTH = 80;

export type AgentConfig = {
  /** RETAINER_AGENT_RUNTIME_SECRET: the runtime credential. */
  runtimeSecret: string;
  /** Hosted: the agent function URL's origin. Unset: the stream runs through this API. */
  agentOrigin?: string | undefined;
  /** RETAINER_MASTRA_DATABASE_URL: the read-only store for a chat's messages. */
  readStoreUrl?: string | undefined;
  personDailySteps: number;
  workspaceDailySteps: number;
  /** Key mode: an API key may open chats, since nobody signs in. */
  keys: boolean;
  platformAdmin?: boolean;
  /** How long one tool request waits for an extension job; tests shorten it. */
  extensionWaitMs?: number | undefined;
  jobs?: boolean | undefined;
};

/** A saved chat message as the read endpoint returns it. */
type ChatUIMessage = { id: string; role: string; parts: unknown[] };

const unavailable = () =>
  new AppError(503, 'agent_unavailable', 'the workspace agent is not set up on this server');

type SessionRow = {
  id: string;
  workspace_id: string;
  kind: 'chat' | 'task';
  access_kind: 'ordinary' | 'staff';
  client: 'web' | 'cli' | 'task' | 'whatsapp' | null;
  status: 'open' | 'deleted';
  owner: string;
  person_id: string | null;
  title: string;
  tools: unknown[];
  extension_tools: Record<string, ExtensionToolRef>;
  system_blocks: string[];
  last_date: string | null;
  page_id: string | null;
  generation: number;
  limits: Record<string, number>;
  created_at: Date;
  last_active_at: Date;
};

/** Web chats alone are prompted for suggested replies, so only theirs have footers to strip. */
const offersReplies = (client: SessionRow['client'] | undefined) => client === 'web';

/** A task job's claim (§9.3): the delivery's job token instead of a stream token. */
const jobClaimBody = z.strictObject({
  job: z.string().min(1).max(500),
  notAfter: z.iso.datetime().optional(),
  build: z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .optional(),
});

const claimBody = z.strictObject({
  streamToken: z.string().min(1).max(500),
  /** The latest deadline the runtime's invocation allows (§6.3). */
  notAfter: z.iso.datetime().optional(),
  /** The agent function's build, for the hosted writer lease (§10.2). */
  build: z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .optional(),
  /** The first message's start, kept when the chat has no title yet (§3.1). */
  title: z.string().max(1000).optional(),
});

const toolBody = z.strictObject({
  toolCallId: z.string().min(1).max(200),
  input: z.unknown().optional(),
});

const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const reportBody = z.strictObject({
  stepId: z.string().min(1).max(200),
  usage: z.strictObject({ input: count, cacheRead: count, cacheWrite: count, output: count }),
  cacheCreation: z
    .strictObject({ ephemeral_5m_input_tokens: count, ephemeral_1h_input_tokens: count })
    .nullable()
    .optional(),
  webSearches: count.nullable(),
  toolCalls: count,
  finishReason: z.string().max(100).optional(),
  rawFinishReason: z.string().max(100).nullable().optional(),
  model: z.string().min(1).max(200).optional(),
});

const closeBody = z.strictObject({
  status: z.enum(CLOSE_STATUSES as unknown as [string, ...string[]]),
  errorCode: z.string().max(100).nullable().optional(),
  durationMs: count,
  /** A task's answer, already checked against its schema by the runtime (§9.3). */
  answer: z.json().optional(),
  /** The task used its repair turn (§9.3). */
  repaired: z.boolean().optional(),
});

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success)
    throw new AppError(400, 'invalid_request', parsed.error.issues[0]?.message ?? 'invalid body');
  return parsed.data;
}

/**
 * The workspace agent's sessions on the API (agent spec §6.1): a person's
 * chats, and the runtime routes the agent runtime calls for each turn. The
 * history itself lives in Mastra's tables, which only the runtime writes;
 * this module reads them for the chat read endpoint and erases them through
 * `agent-runtime`.
 */
export class AgentSessions {
  private store: MastraStoreHandle | undefined;
  constructor(
    private readonly sql: Sql,
    private readonly host: RetainerToolHost,
    private readonly config: AgentConfig,
    private readonly extensions: {
      catalog?: RuntimeCatalog | undefined;
      queue?: ExtensionQueue | undefined;
      jobTool?:
        | ((
            binding: AgentBinding,
            name: string,
            input: unknown,
          ) => Promise<RetainerToolResult | { pending: true }>)
        | undefined;
    } = {},
    private readonly whatsapp?: WhatsAppTransport | undefined,
  ) {}

  /** Closes the read store's pool. */
  async dispose() {
    await this.store?.close();
    this.store = undefined;
  }

  private owner(caller: Caller) {
    if (caller.staff && !this.config.platformAdmin) throw staffAccessLost();
    const owned = agentAccessOf(caller, { keys: this.config.keys });
    if (!owned)
      throw new AppError(
        403,
        'forbidden',
        'Chats with the workspace agent are for people: sign in to the web app or use the Retainer CLI.',
      );
    if (!caller.scopes.includes('read') && !caller.scopes.includes('admin'))
      throw new AppError(403, 'forbidden', 'You need access to this workspace to chat in it.');
    return owned;
  }

  private async session(tx: Tx, owner: string, id: string, lock = false) {
    if (!z.uuid().safeParse(id).success) throw notFound('chat');
    const row = lock
      ? await lockSession<SessionRow>(tx, id)
      : (await tx<SessionRow[]>`select * from agent_sessions where id = ${id}`)[0];
    if (row?.kind !== 'chat' || row.status !== 'open' || row.owner !== owner)
      throw notFound('chat');
    return row;
  }

  // ------------------------------------------------------------------ chats

  /** Creates a chat with its tools and system blocks pinned (§3.5, §8.3). */
  async createChat(caller: Caller, client: 'web' | 'cli' | undefined = undefined) {
    const owned = this.owner(caller);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await admitStaff(tx, caller);
      const row = await this.insertChat(tx, caller, owned, caller.staff ? 'web' : client);
      return { id: row.id, title: row.title, createdAt: row.created_at.toISOString() };
    });
  }

  /** The person's chat beside one page: the open one, or a new one. */
  async pageChat(caller: Caller, id: string) {
    const owned = this.owner(caller);
    if (!caller.scopes.some((scope) => scope === 'write' || scope === 'admin'))
      throw forbidden('An editor must open the chat beside a page.');
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await admitStaff(tx, caller);
      // Locked, so two clicks at once open one chat.
      await lockPage(tx, id);
      const [open] = await tx<Pick<SessionRow, 'id' | 'title' | 'created_at'>[]>`
        select id, title, created_at from agent_sessions where owner = ${owned.owner} and page_id = ${id}
          and kind = 'chat' and status = 'open'
          and access_kind = ${caller.staff ? 'staff' : 'ordinary'}
        order by created_at desc limit 1`;
      const row = open ?? (await this.insertChat(tx, caller, owned, 'web', id));
      return { id: row.id, title: row.title, createdAt: row.created_at.toISOString() };
    });
  }

  async automationChat(
    caller: Caller,
    id: string,
    kind: 'plan' | 'voice_agent' | 'request' = 'plan',
  ) {
    const request = kind === 'request';
    const owned = this.owner(caller);
    if (
      !owned.personId ||
      caller.staff ||
      caller.person?.check.kind !== 'session' ||
      !caller.scopes.some((scope) => scope === 'write' || scope === 'admin')
    )
      throw forbidden('An editor must open the automation chat.');
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await lockPerson(tx, caller);
      const workspace = caller.workspaceId;
      const [setup] = request
        ? await tx<
            { chat_id: string | null; plan_id: string | null; voice_id: string | null }[]
          >`select a.chat_id,d.plan_id,a.voice_receipt->>'savedId' as voice_id from automation_requests a
        left join job_drafts d on d.workspace_id=a.workspace_id and d.id=a.job_draft_id
        where a.workspace_id=${workspace} and a.owner_id=${owned.personId} and a.id=${id} and a.journey and a.cancelled_at is null for update of a`
        : [];
      if (request && !setup) throw notFound('automation request');
      // An agent and its own plan are one automation, edited in one chat.
      const [pair] = request
        ? []
        : await tx<
            { plan_id: string; agent_id: string }[]
          >`select id as plan_id,agent_id from job_plans
            where workspace_id=${workspace} and status<>'archived' and agent_id is not null
              and ${kind === 'plan' ? tx`id=${id}` : tx`agent_id=${id}`}`;
      const planId = request ? setup?.plan_id : kind === 'plan' ? id : pair?.plan_id;
      const voiceId = request ? setup?.voice_id : kind === 'voice_agent' ? id : pair?.agent_id;
      const [plan] = planId
        ? await tx<
            { chat_id: string | null; kind: string }[]
          >`select chat_id,kind from job_plans where workspace_id=${workspace} and id=${planId} for update`
        : [];
      const [voice] = voiceId
        ? await tx<
            { chat_id: string | null }[]
          >`select chat_id from voice_agents where workspace_id=${workspace} and id=${voiceId} for update`
        : [];
      if (!request && (kind === 'plan' ? plan?.kind !== 'shared' : !voice))
        throw notFound('automation');
      const primaryChat = pair
        ? (voice?.chat_id ?? plan?.chat_id)
        : (plan?.chat_id ?? voice?.chat_id ?? setup?.chat_id);
      const [chat] = await tx<
        SessionRow[]
      >`select * from agent_sessions where workspace_id=${workspace}
        and owner=${owned.owner} and status='open' and (id=${primaryChat ?? null}
        or ${planId ?? null}::uuid=any(automation_plan_ids) or ${voiceId ?? null}::uuid=any(automation_voice_ids))
        order by (id=${setup?.chat_id ?? primaryChat ?? null}) desc nulls last,created_at limit 1`;
      const row = chat ?? (await this.insertChat(tx, caller, owned, 'web'));
      if (plan && planId) {
        await tx`update agent_sessions set automation_plan_ids=array_append(automation_plan_ids,${planId}::uuid)
          where workspace_id=${workspace} and id=${row.id} and not (${planId}::uuid=any(automation_plan_ids))`;
        await tx`update job_plans set chat_id=${row.id} where workspace_id=${workspace} and id=${planId ?? null}
          and (chat_id is null or not exists(select 1 from agent_sessions where workspace_id=${workspace} and id=job_plans.chat_id and status='open'))`;
      }
      if (voice && voiceId) {
        await tx`update agent_sessions set automation_voice_ids=array_append(automation_voice_ids,${voiceId}::uuid)
          where workspace_id=${workspace} and id=${row.id} and not (${voiceId}::uuid=any(automation_voice_ids))`;
        await tx`update voice_agents set chat_id=${row.id} where workspace_id=${workspace} and id=${voiceId ?? null}
          and (chat_id is null or not exists(select 1 from agent_sessions where workspace_id=${workspace} and id=voice_agents.chat_id and status='open'))`;
      }
      if (request)
        await tx`update automation_requests set chat_id=${row.id} where workspace_id=${workspace} and id=${id}`;
      await recheckBrowserWrite(tx, caller);
      return { id: row.id, title: row.title, createdAt: row.created_at.toISOString() };
    });
  }

  private async insertChat(
    tx: Tx,
    caller: Caller,
    owned: { owner: string; personId: string | null },
    client: 'web' | 'cli' | 'whatsapp' | undefined,
    page: string | null = null,
  ) {
    const { tools, extensionTools } = await pinnedTools(
      tx,
      caller,
      this.host,
      this.extensions.catalog,
      client === 'web' || client === 'whatsapp',
      client === 'cli' && !!caller.cli,
      this.config.jobs === true &&
        !this.config.keys &&
        !caller.staff &&
        ((client === 'web' && caller.person?.check.kind === 'session') ||
          (client === 'cli' && !!jobCliIdentity(caller))),
    );
    if (client === 'whatsapp') tools.push(reactionTool);
    const [row] = await tx<SessionRow[]>`
      insert into agent_sessions (workspace_id, kind, client, access_kind, owner, person_id, page_id, tools, extension_tools, system_blocks, limits)
      values (${caller.workspaceId}, 'chat', ${client ?? null}, ${caller.staff ? 'staff' : 'ordinary'}, ${owned.owner}, ${owned.personId}, ${page},
        ${tx.json(jsonValue(tools))}, ${tx.json(jsonValue(extensionTools))},
        ${tx.json(offersReplies(client) ? [BASE_SYSTEM_PROMPT, SUGGESTED_REPLIES_PROMPT] : [BASE_SYSTEM_PROMPT])},
        ${tx.json(jsonValue(CHAT_LIMITS))})
      returning *`;
    if (!row) throw new Error('chat insert returned no row');
    return row;
  }

  async listChats(caller: Caller) {
    const owned = this.owner(caller);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const rows = await tx<
        {
          id: string;
          title: string;
          client: SessionRow['client'];
          created_at: Date;
          last_active_at: Date;
          running: boolean;
        }[]
      >`
        select s.id, s.title, s.client, s.created_at, s.last_active_at,
          exists(select 1 from agent_turns t where t.session_id = s.id and t.status = 'running') as running
        from agent_sessions s where s.owner = ${owned.owner} and s.kind = 'chat' and s.status = 'open'
        order by s.last_active_at desc, s.id desc limit 200`;
      return {
        chats: rows.map((row) => ({
          id: row.id,
          title: row.title,
          createdAt: row.created_at.toISOString(),
          lastActiveAt: row.last_active_at.toISOString(),
          status: row.running ? 'running' : 'idle',
          ...(row.client === 'whatsapp' ? { client: 'whatsapp' as const } : {}),
        })),
      };
    });
  }

  /**
   * The chat and its messages, without the parts the server added, with each
   * finished turn's ending after its messages (§6.1). The runtime sends an
   * ending after it closes the store, so it is never in Mastra's history; it
   * comes from `agent_turns`, placed by the message ID the claim issued.
   */
  async getChat(caller: Caller, id: string) {
    const owned = this.owner(caller);
    const chat = await inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      const row = await this.session(tx, owned.owner, id);
      const turns = await tx<
        {
          status: string;
          message_id: string | null;
          error_code: string | null;
          stopping: boolean;
        }[]
      >`
        select status, message_id, error_code,
          status <> 'running' and stopped_at is null
            and deadline + make_interval(secs => ${GRACE_MS / 1000}) > clock_timestamp() as stopping
        from agent_turns where session_id = ${id}
        order by claimed_at, generation`;
      return { row, turns };
    });
    const endings: TurnEnding[] = chat.turns.flatMap((turn) =>
      turn.message_id && turn.status !== 'completed' && turn.status !== 'running'
        ? [{ messageId: turn.message_id, status: turn.status, code: turn.error_code }]
        : [],
    );
    const saved = (await readChatMessages(
      this.readStore(),
      id,
      offersReplies(chat.row.client),
    )) as ChatUIMessage[];
    return {
      id: chat.row.id,
      title: chat.row.title,
      running: chat.turns.at(-1)?.status === 'running',
      // Cancelled, and the runtime may still save the step it was on (§6.5).
      stopping: chat.turns.at(-1)?.stopping ?? false,
      messages: withTurnEndings(saved, endings),
      ...(pinsBuilds(chat.row.tools as { name: string }[])
        ? { preparedBuilds: true as const }
        : {}),
    };
  }

  /** The API's read-only Mastra store (§5.2), opened on first use. */
  private readStore() {
    if (!this.config.readStoreUrl) throw unavailable();
    this.store ??= createMastraStore({ connectionString: this.config.readStoreUrl, max: 2 });
    return this.store;
  }

  /** A stream token: it can start a turn on this chat and nothing else (§7.3). */
  async streamToken(caller: Caller, id: string, origin: string) {
    const owned = this.owner(caller);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await admitStaff(tx, caller);
      await this.session(tx, owned.owner, id);
      // Refused at once for a person who has lost access.
      await agentCaller(tx, caller.workspaceId, owned.access);
      const tokenId = randomUUID();
      const { token, hash } = mintToken(STREAM_TOKEN_PREFIX, caller.workspaceId, tokenId);
      const [row] = await tx<{ expires_at: Date }[]>`
        insert into agent_stream_tokens (id, workspace_id, session_id, token_hash, access, expires_at)
        values (${tokenId}, ${caller.workspaceId}, ${id}, ${hash}, ${tx.json(owned.access)},
          clock_timestamp() + make_interval(secs => ${STREAM_TOKEN_MS / 1000}))
        returning expires_at`;
      const streamUrl = this.config.agentOrigin
        ? `${this.config.agentOrigin}/chats/${id}/stream`
        : `${origin}/v1/agent/chats/${id}/stream`;
      return { token, expiresAt: row?.expires_at.toISOString(), streamUrl };
    });
  }

  /** Stops a running turn (§6.5): fenced and recorded as `cancelled` at once. */
  async cancel(caller: Caller, id: string) {
    const owned = this.owner(caller);
    return inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await admitStaff(tx, caller);
      await this.session(tx, owned.owner, id, true);
      return { cancelled: await cancelTurn(tx, id) };
    });
  }

  /**
   * Deletes a chat (§5.4): cancels its turn and erases its stored content at
   * once. A chat whose runtime may still be at work (a running turn, or one
   * stopped moments ago) keeps its row, marked deleted and without its
   * title, until that runtime has stopped: the turn stays fenced
   * as `cancelled`, so the runtime's poll sees the cancel and a step already
   * under way still counts (§6.5). Maintenance then erases again and deletes
   * the row.
   */
  async deleteChat(caller: Caller, id: string) {
    const owned = this.owner(caller);
    await inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await admitStaff(tx, caller);
      if (!z.uuid().safeParse(id).success) throw notFound('chat');
      const [linked] = await tx<
        { id: string; generation: number }[]
      >`select id, generation from agent_whatsapp_links where
        workspace_id = ${caller.workspaceId} and user_id = ${owned.personId} and session_id = ${id} for update`;
      await this.session(tx, owned.owner, id, true);
      if (linked)
        await tx`update agent_whatsapp_links set session_id = null,
        generation = generation + 1, activated_at = clock_timestamp(), dispatch_hash = null,
        dispatch_until = null where id = ${linked.id}`;
      await cancelTurn(tx, id);
      await eraseAgentContent(tx, caller.workspaceId, [id]);
      await tx`update agent_whatsapp_inbox set body = null, provider_message_id = null,
        recipient = null, notice = null, state = 'done'
        where session_id = ${id} or (link_id = ${linked?.id ?? null}
          and generation = ${linked?.generation ?? null})`;
      // Whether a runtime may still be at work, cancelled just now or by an
      // earlier Stop: it hasn't closed, and its deadline plus the grace hasn't
      // passed. Maintenance deletes the row by the same test.
      const [live] = await tx`
        select 1 from agent_turns where session_id = ${id} and stopped_at is null
          and deadline + make_interval(secs => ${GRACE_MS / 1000}) > clock_timestamp()`;
      await tx`delete from feature_build_drafts where chat_id = ${id}`;
      if (live) await tx`update agent_sessions set status = 'deleted', title = '' where id = ${id}`;
      else await tx`delete from agent_sessions where id = ${id}`;
    });
  }

  // --------------------------------------------------------- runtime routes

  /**
   * Claims a turn for the runtime (§6.2, §7.3): it presents the runtime
   * credential and the client's stream token, and gets a turn token, the run
   * ID, the pinned tools and system blocks, and any server-added parts. The
   * day's limits are checked first (§10.2).
   */
  async claim(credential: string | undefined, sessionId: string, body: unknown) {
    if (!isRuntimeCredential(this.config.runtimeSecret, credential))
      throw new AppError(401, 'unauthorized', 'the agent runtime credential is missing or wrong');
    if (body && typeof body === 'object' && 'job' in body) {
      if (typeof body.job === 'string' && body.job.startsWith(WHATSAPP_JOB_PREFIX))
        return this.claimWhatsApp(sessionId, body);
      return this.claimTask(sessionId, body);
    }
    const input = parse(claimBody, body);
    const parsed = parseToken(STREAM_TOKEN_PREFIX, input.streamToken);
    if (!parsed || !z.uuid().safeParse(sessionId).success)
      throw new AppError(401, 'unauthorized', 'the stream token is invalid or expired');
    const workspaceId = parsed.workspaceId;
    return inWorkspace(this.sql, workspaceId, async (tx) => {
      const [stream] = await tx<{ token_hash: string; access: unknown }[]>`
        select token_hash, access from agent_stream_tokens
        where id = ${parsed.id} and session_id = ${sessionId} and expires_at > clock_timestamp()`;
      if (!stream || !secretMatches(stream.token_hash, parsed.secret))
        throw new AppError(401, 'unauthorized', 'the stream token is invalid or expired');
      const access = agentAccessSchema.parse(stream.access);
      if (access.kind === 'staff') {
        if (!this.config.platformAdmin) throw staffAccessLost();
        await staffIdentity(tx, access, workspaceId, true);
      }
      const session = await lockSession<SessionRow>(tx, sessionId);
      if (session?.status !== 'open') throw notFound('chat');
      this.checkStaffChat(session, access);
      // Access follows the credential that minted the turn, as it is now (§6.7).
      const caller = await agentCaller(tx, workspaceId, access);
      await this.checkDay(tx, session);
      const claimed = await claimTurn(tx, workspaceId, {
        sessionId,
        access,
        ...(input.notAfter ? { notAfter: new Date(input.notAfter) } : {}),
        ...(input.build ? { build: input.build } : {}),
      });
      // The context counts as delivered once a step of a turn has been
      // reported: the runtime saves the message before its first model
      // request, so a turn that died before that gets it again (§3.5).
      const first = (await sessionTotals(tx, sessionId)).steps === 0;
      const addedParts = await this.addedParts(tx, session, caller, first);
      const title = input.title?.replace(/\s+/g, ' ').trim().slice(0, TITLE_LENGTH);
      if (!session.title && title)
        await tx`update agent_sessions set title = ${title} where id = ${sessionId} and title = ''`;
      const { maxSteps, maxOutputTokens, maxToolCalls, webMaxUses } = sessionLimits(session);
      return {
        turnToken: claimed.token,
        turnId: claimed.turn.id,
        generation: claimed.turn.generation,
        runId: claimed.turn.run_id,
        messageId: claimed.turn.message_id,
        deadline: claimed.turn.deadline.toISOString(),
        session: {
          id: session.id,
          kind: session.kind,
          firstTurn: first,
          ...(offersReplies(session.client) ? { suggestedReplies: true } : {}),
          systemBlocks: session.system_blocks,
          tools: session.tools,
        },
        addedParts,
        channel: undefined,
        limits: { maxSteps, maxOutputTokens, maxToolCalls, webMaxUses },
      };
    });
  }

  /** Only the dispatcher can mint a token for inbox work. The job's ID names
   * the link, while the returned session is the member's private chat. */
  private async claimWhatsApp(linkId: string, body: unknown) {
    const input = parse(jobClaimBody, body);
    const parsed = parseToken(WHATSAPP_JOB_PREFIX, input.job);
    const invalid = () =>
      new AppError(401, 'unauthorized', 'the WhatsApp job is no longer available');
    if (!parsed || parsed.id !== linkId) throw invalid();
    const workspaceId = parsed.workspaceId;
    const result = await inWorkspace(this.sql, workspaceId, async (tx) => {
      // Membership locks precede the link/session locks. Read the subject
      // first, then recheck the binding after taking both.
      const [subject] = await tx<{ user_id: string }[]>`
        select user_id from agent_whatsapp_links where id = ${linkId} and workspace_id = ${workspaceId}`;
      if (!subject) throw invalid();
      await lockMemberShared(tx, workspaceId, subject.user_id);
      const link = await lockWhatsAppLink(tx, linkId);
      if (
        !link ||
        link.workspace_id !== workspaceId ||
        link.user_id !== subject.user_id ||
        !link.dispatch_hash ||
        !secretMatches(link.dispatch_hash, parsed.secret)
      )
        throw invalid();
      const [lease] = await tx`select 1 from agent_whatsapp_links
        where id = ${linkId} and dispatch_until > clock_timestamp()`;
      if (!lease) throw invalid();
      const access = {
        kind: 'whatsapp' as const,
        userId: link.user_id,
        linkId,
        generation: link.generation,
      };
      const caller = await agentCaller(tx, workspaceId, access);
      const owner = `user:${link.user_id}`;
      let session = link.session_id
        ? await lockSession<SessionRow>(tx, link.session_id)
        : undefined;
      if (
        session &&
        (session.status !== 'open' || session.owner !== owner || session.client !== 'whatsapp')
      )
        throw invalid();
      const [last] = session
        ? await tx<{ status: string; busy: boolean; ended: Date }[]>`
        select status, stopped_at is null and deadline + make_interval(secs => ${GRACE_MS / 1000})
          > clock_timestamp() as busy, coalesce(finished_at, claimed_at) as ended
        from agent_turns where session_id = ${session.id} order by generation desc limit 1`
        : [];
      if (last?.busy)
        throw new AppError(
          409,
          'turn_running',
          'a turn is already running or stopping in this chat',
        );
      const items = await tx<{ id: string; body: string; provider_message_id: string }[]>`
        select i.id, i.body, i.provider_message_id from agent_whatsapp_inbox i
        join (
          select id, sum(length(body) + 2) over (order by created_at, id) as chars
          from agent_whatsapp_inbox where link_id = ${linkId}
            and workspace_id = ${workspaceId} and generation = ${link.generation} and state = 'waiting'
        ) ordered on ordered.id = i.id
        where ordered.chars <= ${MAX_MESSAGE_CHARS + 2}
        order by i.created_at, i.id for update of i`;
      const selected: string[] = [];
      let text = '';
      for (const item of items) {
        const next = text ? `${text}\n\n${item.body}` : item.body;
        if (next.length > MAX_MESSAGE_CHARS) break;
        selected.push(item.id);
        text = next;
      }
      const head = selected[0];
      if (!head) throw invalid();
      if (await this.dayUse(tx, { kind: 'chat', owner })) {
        await tx`update agent_whatsapp_inbox set body = null,
          state = case when id = ${head} then 'reply' else 'done' end,
          notice = case when id = ${head} then 'limit' else null end
          where id = any(${selected}::uuid[])`;
        await tx`update agent_whatsapp_links set dispatch_hash = null, dispatch_until = null where id = ${linkId}`;
        return new AppError(429, 'limit_reached', 'the daily agent limit was reached');
      }
      if (
        !session ||
        (last &&
          (['context_limit_reached', 'history_rejected'].includes(last.status) ||
            Date.now() - last.ended.getTime() >= 8 * 60 * 60_000))
      ) {
        session = await this.insertChat(
          tx,
          { ...caller, userId: link.user_id },
          { owner, personId: link.user_id },
          'whatsapp',
        );
      }
      const claimed = await claimTurn(tx, workspaceId, {
        sessionId: session.id,
        access,
        ...(input.notAfter ? { notAfter: new Date(input.notAfter) } : {}),
        ...(input.build ? { build: input.build } : {}),
      });
      await tx`update agent_whatsapp_links set session_id = ${session.id}, dispatch_hash = null,
        dispatch_until = null where id = ${linkId}`;
      await tx`update agent_whatsapp_inbox set session_id = ${session.id}, turn_id = ${claimed.turn.id},
        state = case when id = ${head} then 'claimed' else 'done' end where id = any(${selected}::uuid[])`;
      await tx`update agent_whatsapp_inbox set session_id = ${session.id} where link_id = ${linkId}
        and generation = ${link.generation} and state = 'waiting'`;
      const first = (await sessionTotals(tx, session.id)).steps === 0;
      const addedParts = await this.addedParts(tx, session, caller, first);
      if (!session.title) {
        const title = text.replace(/\s+/g, ' ').trim().slice(0, TITLE_LENGTH);
        await tx`update agent_sessions set title = ${title} where id = ${session.id}`;
      }
      return {
        turnToken: claimed.token,
        turnId: claimed.turn.id,
        generation: claimed.turn.generation,
        runId: claimed.turn.run_id,
        messageId: claimed.turn.message_id,
        deadline: claimed.turn.deadline.toISOString(),
        session: {
          id: session.id,
          kind: session.kind,
          firstTurn: first,
          systemBlocks: session.system_blocks,
          tools: session.tools,
        },
        limits: sessionLimits(session),
        addedParts,
        channel: {
          kind: 'whatsapp' as const,
          text,
          typingMessageId: items.at(selected.length - 1)?.provider_message_id,
        },
      };
    });
    if (result instanceof AppError) throw result;
    return result;
  }

  /**
   * Claims a task's turn (§9.3): the dispatcher's job token, with the runtime
   * credential, for a turn under the task's own grant (§7.3). The deadline is
   * 14 minutes, never past the task's expiry; the limits are what the task
   * has left, since a delivered-again job continues the same session (§10.1).
   */
  private async claimTask(sessionId: string, body: unknown) {
    const input = parse(jobClaimBody, body);
    const parsed = parseToken(JOB_TOKEN_PREFIX, input.job);
    if (!parsed || parsed.id !== sessionId?.toLowerCase())
      throw new AppError(401, 'unauthorized', 'the job token is invalid or expired');
    const workspaceId = parsed.workspaceId;
    // A task that can't run any more is ended in a transaction that commits,
    // and the claim is refused after it: throwing inside would roll the
    // ending back, and every redelivery would try again.
    const claimed = await inWorkspace(this.sql, workspaceId, async (tx) => {
      const session = await lockTaskForEnding<SessionRow>(tx, sessionId);
      const [task] = await tx<TaskRow[]>`
        select * from agent_tasks where session_id = ${sessionId} for update`;
      if (
        !session ||
        !task ||
        task.state !== 'running' ||
        !task.job_token_hash ||
        !secretMatches(task.job_token_hash, parsed.secret)
      )
        throw new AppError(401, 'unauthorized', 'the job token is invalid or expired');
      if (task.expires_at.getTime() <= Date.now()) {
        await completeTask(tx, sessionId, { status: 'failed', code: 'timed_out' });
        return new AppError(409, 'task_expired', 'the task expired before it could run');
      }
      const access = { kind: 'task' as const, sessionId };
      // The grant holds only while the caller waits on this task (§9.2).
      await agentCaller(tx, workspaceId, access);
      // A day's allowance that's used up ends the task now; its caller gets
      // `limit_reached` instead of waiting out every redelivery.
      if (await this.dayUse(tx, session)) {
        await completeTask(tx, sessionId, { status: 'failed', code: 'limit_reached' });
        return new AppError(
          429,
          'limit_reached',
          "today's agent steps for this workspace are used up; try again tomorrow",
        );
      }
      const limits = sessionLimits(session);
      const { steps, tool_calls: toolCalls } = await sessionTotals(tx, sessionId);
      if (steps >= limits.maxSteps) {
        await completeTask(tx, sessionId, { status: 'failed', code: 'limit_reached' });
        return new AppError(429, 'limit_reached', 'the task used all its steps');
      }
      const deadline = taskDeadline(task, input.notAfter ? new Date(input.notAfter) : undefined);
      const claimed = await claimTurn(tx, workspaceId, {
        sessionId,
        access,
        notAfter: deadline,
        ...(input.build ? { build: input.build } : {}),
      });
      await leaseTask(tx, sessionId, claimed.turn.deadline);
      const [workspace] = await tx<{ settings: WorkspaceSettings }[]>`
        select settings from workspaces where id = ${workspaceId}`;
      const day = workspaceDate(new Date(), workspace?.settings.timeZone).day;
      return {
        turnToken: claimed.token,
        turnId: claimed.turn.id,
        generation: claimed.turn.generation,
        runId: claimed.turn.run_id,
        messageId: claimed.turn.message_id,
        deadline: claimed.turn.deadline.toISOString(),
        session: {
          id: session.id,
          kind: session.kind,
          firstTurn: steps === 0,
          systemBlocks: session.system_blocks,
          tools: session.tools,
        },
        addedParts: [],
        channel: undefined,
        task: {
          extension: task.caller_kind === 'extension',
          firstMessage: taskFirstMessage(task.input ?? undefined, day),
          outputSchema: task.output_schema,
          repaired: task.repaired,
        },
        limits: {
          maxSteps: limits.maxSteps - steps,
          maxOutputTokens: limits.maxOutputTokens,
          // What the whole task has left, like its steps (§10.1).
          maxToolCalls: Math.max(0, limits.maxToolCalls - toolCalls),
          webMaxUses: limits.webMaxUses,
        },
      };
    });
    if (claimed instanceof AppError) throw claimed;
    return claimed;
  }

  /**
   * The per-chat context until a turn has delivered it, or "Today is …" on a
   * later date (§3.5). The date is recorded as told only when the turn
   * reports its first step (`report`), for the same reason.
   */
  private async addedParts(tx: Tx, session: SessionRow, caller: Caller, first: boolean) {
    const [workspace] = await tx<{ name: string; settings: WorkspaceSettings }[]>`
      select name, settings from workspaces where id = ${session.workspace_id}`;
    const date = workspaceDate(new Date(), workspace?.settings.timeZone);
    const plans = await tx<
      { id: string; name: string; note: string | null }[]
    >`select p.id,v.name,v.note from job_plans p
      left join job_plan_versions v on v.workspace_id=p.workspace_id and v.id=p.active_version_id
      where p.workspace_id=${session.workspace_id} and (p.chat_id=${session.id} or exists(
        select 1 from agent_sessions s where s.workspace_id=p.workspace_id and s.id=${session.id} and p.id=any(s.automation_plan_ids)))`;
    const automationContext = plans.map(
      (plan) =>
        `Automation in this chat: ${plan.name ?? 'Draft'} (plan:${plan.id}). Read get_automation before changing it.${plan.note ? ` Latest version note: ${plan.note}` : ''}`,
    );
    const voices = await tx<
      { id: string; name: string; note: string | null }[]
    >`select a.id,a.name,v.note from voice_agents a left join voice_agent_versions v on v.workspace_id=a.workspace_id and v.id=a.active_version_id where a.workspace_id=${session.workspace_id} and (a.chat_id=${session.id} or exists(
      select 1 from agent_sessions s where s.workspace_id=a.workspace_id and s.id=${session.id} and a.id=any(s.automation_voice_ids)))`;
    for (const voice of voices)
      automationContext.push(
        `Automation in this chat: ${voice.name} (voice_agent:${voice.id}). Read get_automation before changing it.${voice.note ? ` Latest version note: ${voice.note}` : ''}`,
      );
    const [setup] = await tx<
      { id: string; title: string }[]
    >`select a.id,a.title from automation_requests a where a.workspace_id=${session.workspace_id}
      and a.chat_id=${session.id} and a.owner_id=${session.person_id} and a.cancelled_at is null
      and ${automationDecisionAudience(tx, session.person_id, false)} order by a.created_at desc limit 1`;
    if (setup)
      automationContext.push(
        `Automation request ${setup.id} for ${setup.title}. Read get_automation_status before continuing.`,
      );
    if (session.page_id) {
      const page = await chatPage(tx, session.page_id);
      if (page)
        automationContext.push(
          `This chat is open beside the page ${JSON.stringify(page.title)} (page ID ${session.page_id}, draft revision ${page.revision}). The person sees each draft you save at once. Read it with get_page before changing it.`,
        );
    }
    if (!first && session.last_date === date.day) return automationContext;
    if (!first) return [datePart(date), ...automationContext];
    const tools = session.tools as { name: string }[];
    const schema = await getSchema(tx, session.workspace_id);
    const names = (ids: string[]) =>
      ids.map((id) => schema.objectsById.get(id)?.name).filter((name): name is string => !!name);
    return [
      ...automationContext,
      chatContext({
        ownerName:
          caller.person?.name ?? caller.actor.name?.replace(/^Retainer agent for /, '') ?? '',
        personal: !!caller.person,
        workspaceName: workspace?.name ?? '',
        objects: names(schema.entityTypeIds),
        eventTypes: names(schema.eventTypeIds),
        date,
        client: session.client,
        jobs: pinsJobs(tools),
        jobAuthoring: pinsJobAuthoring(tools),
        automations: tools.some(({ name }) => name === 'prepare_automation'),
        jobBatchReview: pinsJobBatchReview(tools),
        builds: pinsBuilds(tools),
        pages: pinsPages(tools),
        reactions: pinsReactions(tools),
      }),
    ];
  }

  /** Agent steps already spent today, for the workspace and the chat's person (§10.1). */
  private async dayUse(tx: Tx, session: Pick<SessionRow, 'owner' | 'kind'>) {
    const rows = await tx<{ subject: string; steps: number }[]>`
      select subject, steps from agent_days
      where day = (now() at time zone 'utc')::date and subject in ('workspace', ${session.owner})`;
    const workspace = rows.find((row) => row.subject === 'workspace')?.steps ?? 0;
    const person =
      session.kind === 'chat' ? (rows.find((row) => row.subject === session.owner)?.steps ?? 0) : 0;
    return (
      workspace >= this.config.workspaceDailySteps ||
      (session.kind === 'chat' && person >= this.config.personDailySteps)
    );
  }

  private async checkDay(tx: Tx, session: SessionRow) {
    if (await this.dayUse(tx, session))
      throw new AppError(
        429,
        'limit_reached',
        "today's agent steps for this workspace or person are used up; try again tomorrow",
      );
  }

  private checkStaffChat(session: SessionRow, access: AgentAccess) {
    if (access.kind === 'staff') {
      if (
        !this.config.platformAdmin ||
        session.access_kind !== 'staff' ||
        session.owner !== staffOwner(access.userId)
      )
        throw staffAccessLost();
    } else if (session.access_kind === 'staff') throw staffAccessLost();
  }

  /**
   * One Retainer or extension tool call (§8.1). Only tools pinned on the
   * session, under the caller's current access. A tool the caller can't use
   * now gives an error result for the model; a turn that was cancelled or
   * replaced gets 409 `turn_cancelled`, and the runtime aborts.
   */
  async tool(
    token: string,
    sessionId: string,
    name: string,
    body: unknown,
  ): Promise<RetainerToolResult | { pending: true }> {
    const workspaceId = turnTokenWorkspace(token);
    const input = parse(toolBody, body);
    const { verified, session } = await inWorkspace(this.sql, workspaceId, async (tx) => {
      const verified = await verifyTurnToken(tx, token, sessionId);
      if (!verified.live) throw turnCancelled();
      const [session] = await tx<
        SessionRow[]
      >`select * from agent_sessions where id = ${sessionId}`;
      if (!session) throw turnCancelled();
      this.checkStaffChat(session, verified.access);
      return { verified, session };
    });
    const pinned = (session.tools as { kind: string; name: string }[]).find(
      (tool) => tool.name === name,
    );
    if (!pinned || (pinned.kind !== 'retainer' && pinned.kind !== 'extension'))
      return toolError('tool_not_available', `"${name}" is not one of this session's tools`);
    let caller: Caller;
    try {
      // In the workspace: a task's grant is read from its row (§7.3).
      caller = await inWorkspace(this.sql, workspaceId, (tx) =>
        agentCaller(tx, workspaceId, verified.access, verified.binding),
      );
    } catch (error) {
      if (jobAgentFenced(error)) throw turnCancelled();
      if (error instanceof AppError) return toolError(error.code, error.message);
      throw error;
    }
    if (name === REACT_TOOL) return this.react(workspaceId, verified, input.input);
    if (caller.agent?.task?.kind === 'job') {
      if (!this.extensions.jobTool)
        return toolError('tool_unavailable', 'the job tool broker is unavailable');
      try {
        return await this.extensions.jobTool(caller.agent, name, input.input ?? {});
      } catch (error) {
        if (error instanceof z.ZodError)
          return toolError('invalid_job_request', 'the input does not match this job tool');
        if (jobAgentFenced(error)) throw turnCancelled();
        if (error instanceof AppError) return toolError(error.code, error.message);
        throw error;
      }
    }
    // A dry run's task: its writes are reported,
    // not made, and it calls no extension tool.
    const dry = caller.agent?.task?.mode === 'dry';
    if (dry && pinned.kind === 'extension')
      return toolError('dry_run', 'a dry run calls no extension tool');
    if (dry && (RETAINER_WRITE_TOOL_NAMES as readonly string[]).includes(name))
      return {
        ok: true,
        output: { dryRun: true, reported: { tool: name, input: input.input ?? {} } },
      };
    if (pinned.kind === 'retainer') {
      const result = await this.host.call(caller, name, input.input ?? {});
      if (!result.ok && result.error.code === 'turn_cancelled') throw turnCancelled();
      return result;
    }
    const ref = session.extension_tools[name];
    if (!ref) return toolError('extension_removed', `the tool "${name}" is no longer installed`);
    return this.extensionTool(caller, verified.access, verified.turn.deadline, ref, {
      toolCallId: input.toolCallId,
      input: input.input ?? {},
    });
  }

  /** Reacts to one of the WhatsApp messages this turn answers. */
  private async react(
    workspaceId: string,
    { access, turn }: VerifiedTurn,
    body: unknown,
  ): Promise<RetainerToolResult> {
    if (access.kind !== 'whatsapp' || !this.whatsapp)
      return toolError(
        'tool_not_available',
        'reactions work only while answering a message sent from WhatsApp',
      );
    const input = reactionInput.safeParse(body);
    const emoji = input.success ? reactionEmoji(input.data.emoji) : undefined;
    if (!input.success || !emoji)
      return toolError(
        'invalid_input',
        'send one emoji, and optionally message as a number from 1, such as { "emoji": "👍" }',
      );
    const { whatsapp } = this;
    return inWorkspace(this.sql, workspaceId, async (tx) => {
      // Held while sending: a disconnect or workspace switch waits, then nothing more goes out.
      const link = await lockWhatsAppLink(tx, access.linkId);
      const messages = await tx<{ provider_message_id: string | null }[]>`
        select provider_message_id from agent_whatsapp_inbox
        where turn_id = ${turn.id} order by created_at, id`;
      const target = messages.at(
        input.data.message ? input.data.message - 1 : -1,
      )?.provider_message_id;
      if (link?.generation !== access.generation || !target)
        return toolError(
          'message_not_found',
          `this turn answers ${messages.length} message(s); leave message out for the latest`,
        );
      try {
        await whatsapp.react(
          { phone: link.phone, sender: link.sender_id ?? undefined },
          target,
          emoji,
        );
      } catch {
        return toolError(
          'reaction_failed',
          'WhatsApp did not confirm the reaction. Answer in text instead.',
        );
      }
      return { ok: true, output: { reacted: emoji } };
    });
  }

  /** An extension `read` or member-send tool, run as its own job through Retainer (§8.1), and waited for. */
  private async extensionTool(
    caller: Caller,
    access: AgentAccess,
    deadline: Date,
    ref: ExtensionToolRef,
    call: { toolCallId: string; input: unknown },
  ): Promise<RetainerToolResult | { pending: true }> {
    const { catalog, queue } = this.extensions;
    const binding = caller.agent;
    if (!catalog || !queue || !binding)
      return toolError('tool_unavailable', 'extension tools are not available on this server');
    const until = new Date(Math.min(deadline.getTime(), Date.now() + EXTENSION_CALL_MS));
    const started = await inWorkspace(this.sql, caller.workspaceId, async (tx) => {
      await admitStaff(tx, caller);
      await admitAgentTurn(tx, binding);
      const tool = (await installedTools(tx, catalog)).find(
        (entry) => entry.registrationId === ref.registrationId && entry.name === ref.tool,
      );
      if (!tool || tool.status === 'conflict')
        return toolError('extension_removed', `the tool "${ref.tool}" is no longer installed`);
      const memberSend =
        memberSendTool(tool) &&
        (access.kind === 'member' || access.kind === 'cli') &&
        !binding.task &&
        caller.scopes.includes('write');
      if (tool.effect !== 'read' && !memberSend)
        return toolError(
          'tool_not_available',
          'this tool requires a signed-in member with write access',
        );
      // A CLI chat sends only while its login is elevated (§6.7); a `read` tool
      // runs without one, like the agent's own reads.
      if (memberSend && access.kind === 'cli') {
        try {
          await recheckElevation(tx, binding.cli, 'editor', false);
        } catch (error) {
          if (error instanceof AppError) return toolError(error.code, error.message);
          throw error;
        }
      }
      let dedupeKey = `agent:${binding.turnId}:${call.toolCallId}`;
      if (memberSend) {
        // A resampled step repeats the same call; its key must not change (spec §8.1).
        const [message] = await tx<{ message_id: string | null }[]>`
          select message_id from agent_turns where id=${binding.turnId}`;
        if (!message?.message_id)
          return toolError('turn_cancelled', 'the chat message is unavailable');
        // Calendar keeps the namespace its calls had before Gmail joined, so a
        // call that spans a deploy still finds its job.
        dedupeKey = `agent-${tool.registrationId === GOOGLE_CALENDAR_REGISTRATION_ID ? 'calendar' : 'send'}:${requestHash({ session: binding.sessionId, message: message.message_id, tool: ref.tool, input: call.input })}`;
      }
      let connectionId: string | null = null;
      if (tool.connection === 'member') {
        const [connection] = caller.person
          ? await tx<{ id: string }[]>`
              select id from extension_connections where installation_id = ${tool.installationId}
                and owner_id = ${caller.person.id} and state = 'active'`
          : [];
        if (!connection)
          return toolError('tool_not_connected', 'connect your account to use this tool');
        connectionId = connection.id;
      } else if (tool.status !== 'ready') {
        return toolError('tool_not_connected', `the tool "${ref.tool}" is not connected`);
      }
      try {
        // The same tool call ID finds the same job: asking again after `pending` waits on.
        const jobId = await queue.enqueueTool(tx, caller.workspaceId, {
          installationId: tool.installationId,
          connectionId,
          functionId: tool.functionId,
          input: call.input,
          dedupeKey,
          // A task's tool jobs keep its parent's chain, so it still stops at
          // 8 hops (§7.2); a chat's start one.
          ...(await toolCause(tx, binding)),
          expiresAt: until,
          callerUserId: connectionId ? (caller.person?.id ?? null) : null,
          beforeInsert:
            memberSend && binding.cli?.windowId
              ? () =>
                  recheckElevation(tx, binding.cli, 'editor', {
                    kind: 'Workspace agent sends',
                    event: { type: 'workspace_agent_send', tool: tool.name },
                    detail: `Queued ${tool.name} through the workspace agent.`,
                    urgent: true,
                  })
              : undefined,
        });
        return { jobId };
      } catch (error) {
        if (error instanceof AppError && error.status < 500)
          return toolError(error.code, error.message);
        throw error;
      }
    });
    if ('ok' in started) return started;
    const waitUntil = Date.now() + (this.config.extensionWaitMs ?? EXTENSION_WAIT_MS);
    for (;;) {
      const polled = await inWorkspace(this.sql, caller.workspaceId, async (tx) => {
        await admitStaff(tx, caller, false);
        await admitAgentTurn(tx, binding);
        const [job] = await tx<{ status: string; code: string | null; output: unknown }[]>`
          select status, code, output from extension_jobs where id = ${started.jobId}`;
        return job;
      });
      if (!polled) return toolError('tool_failed', 'the tool call disappeared');
      if (polled.status === 'succeeded') return { ok: true, output: polled.output ?? null };
      if (polled.status !== 'queued' && polled.status !== 'running')
        return toolError(polled.code ?? 'tool_failed', 'the tool call failed');
      if (Date.now() >= waitUntil) return { pending: true };
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  /**
   * One step's usage (§10.2): counted once per step ID against the turn, the
   * workspace's day and the person's, written to `ai_usage`, and answered
   * `continue` or `stop`. A late report from an older claim still counts, and
   * is answered `stop`.
   */
  async report(token: string, sessionId: string, body: unknown) {
    const workspaceId = turnTokenWorkspace(token);
    const input = parse(reportBody, body);
    return inWorkspace(this.sql, workspaceId, async (tx) => {
      const initial = await verifyTurnToken(tx, token, sessionId);
      const jobParent =
        initial.access.kind === 'task' && initial.live
          ? await jobAgentParentForSession(tx, sessionId)
          : undefined;
      let jobFenced = false;
      if (jobParent) {
        try {
          await admitJobAgentParent(tx, jobParent);
        } catch (error) {
          if (!jobAgentFenced(error)) throw error;
          jobFenced = true;
        }
      }
      const verified = await verifyTurnToken(tx, token, sessionId, { lock: true });
      const { turn } = verified;
      if (verified.access.kind === 'whatsapp')
        await tx`update agent_whatsapp_inbox set body = null where turn_id = ${turn.id} and body is not null`;
      const [session] = await tx<
        SessionRow[]
      >`select * from agent_sessions where id = ${sessionId}`;
      if (!session) throw notFound('session');
      const limits = sessionLimits(session);
      // A missing count charges the whole allowance, if the session carries web search.
      const carriesSearch = (session.tools as { kind: string }[]).some(
        (tool) => tool.kind === 'web_search',
      );
      const searches = input.webSearches ?? (carriesSearch ? limits.webMaxUses : 0);
      // Extension task steps carry the installation and job. They outlive the task's session, which goes 7
      // days after the task (§5.4).
      const [caller] =
        session.kind === 'task'
          ? await tx<
              {
                extension_job_id: string | null;
                installation_id: string | null;
              }[]
            >`select extension_job_id, installation_id
              from agent_tasks where session_id = ${session.id}`
          : [];
      const inserted = await tx`
        insert into ai_usage (workspace_id, kind, attempt, model, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, usage, partial, agent_session_id, agent_turn_id,
          agent_step_id, user_id, job_id, installation_id)
        values (${turn.workspace_id}, 'agent', 1, ${input.model ?? AGENT_MODEL}, ${input.usage.input},
          ${input.usage.output}, ${input.usage.cacheRead}, ${input.usage.cacheWrite},
          ${tx.json({
            // Stored as the model proxy stores it, which prices the cache writes (§10.3).
            ...(input.cacheCreation ? { cache_creation: input.cacheCreation } : {}),
            server_tool_use: { web_search_requests: searches },
            tool_calls: input.toolCalls,
            ...(input.finishReason ? { finish_reason: input.finishReason } : {}),
            ...(input.rawFinishReason ? { raw_finish_reason: input.rawFinishReason } : {}),
          })}, false, ${session.id}, ${turn.id}, ${input.stepId}, ${session.person_id},
          ${caller?.extension_job_id ?? null}, ${caller?.installation_id ?? null})
        on conflict (agent_session_id, agent_step_id) where kind = 'agent' do nothing
        returning id`;
      let totals = turn;
      if (inserted.length > 0) {
        const [updated] = await tx<(typeof turn)[]>`
          update agent_turns set steps = steps + 1, tool_calls = tool_calls + ${input.toolCalls},
            web_searches = web_searches + ${searches},
            input_tokens = input_tokens + ${input.usage.input},
            output_tokens = output_tokens + ${input.usage.output},
            cache_read_tokens = cache_read_tokens + ${input.usage.cacheRead},
            cache_write_tokens = cache_write_tokens + ${input.usage.cacheWrite}
          where id = ${turn.id} returning *`;
        if (updated) totals = updated;
        // The turn's first counted step: its message, with any server-added
        // parts, was saved and sent, so the date it carried has been told.
        if (updated?.steps === 1) {
          const [workspace] = await tx<{ settings: WorkspaceSettings }[]>`
            select settings from workspaces where id = ${turn.workspace_id}`;
          const day = workspaceDate(turn.claimed_at, workspace?.settings.timeZone).day;
          await tx`update agent_sessions set last_date = ${day} where id = ${session.id}`;
        }
        const subjects = session.kind === 'chat' ? ['workspace', session.owner] : ['workspace'];
        for (const subject of subjects)
          await tx`
            insert into agent_days (workspace_id, day, subject, steps)
            values (${turn.workspace_id}, (now() at time zone 'utc')::date, ${subject}, 1)
            on conflict (workspace_id, day, subject) do update set steps = agent_days.steps + 1`;
      }
      if (!verified.live || jobFenced)
        return {
          action: 'stop' as const,
          reason:
            jobFenced || turn.status === 'cancelled' ? ('cancelled' as const) : ('stale' as const),
        };
      // A task's limits are the whole task's: a job delivered again continues
      // the same session (§10.1).
      if (session.kind === 'task') totals = { ...totals, ...(await sessionTotals(tx, session.id)) };
      const over =
        totals.steps >= limits.maxSteps ||
        totals.tool_calls >= limits.maxToolCalls ||
        totals.web_searches >= limits.webSearches ||
        (await this.dayUse(tx, session));
      return over
        ? { action: 'stop' as const, reason: 'limit_reached' as const }
        : { action: 'continue' as const };
    });
  }

  async inputSaved(token: string, sessionId: string) {
    const workspaceId = turnTokenWorkspace(token);
    await inWorkspace(this.sql, workspaceId, async (tx) => {
      const verified = await verifyTurnToken(tx, token, sessionId);
      if (verified.access.kind !== 'whatsapp') return;
      await tx`update agent_whatsapp_inbox set body = null
        where turn_id = ${verified.turn.id} and body is not null`;
    });
  }

  /** The latest WhatsApp message a running turn answers, to keep typing shown on. */
  async typingTarget(token: string, sessionId: string) {
    return inWorkspace(this.sql, turnTokenWorkspace(token), async (tx) => {
      const { live, access, turn } = await verifyTurnToken(tx, token, sessionId);
      if (!live || access.kind !== 'whatsapp') return undefined;
      const [row] = await tx<{ provider_message_id: string | null }[]>`
        select provider_message_id from agent_whatsapp_inbox
        where turn_id = ${turn.id} order by created_at desc, id desc limit 1`;
      return row?.provider_message_id ?? undefined;
    });
  }

  /** The WhatsApp turn this token ran, once it has closed. */
  async closedWhatsAppTurn(token: string, sessionId: string) {
    const workspaceId = turnTokenWorkspace(token);
    return inWorkspace(this.sql, workspaceId, async (tx) => {
      const { access, turn } = await verifyTurnToken(tx, token, sessionId);
      return access.kind === 'whatsapp' && turn.stopped_at
        ? { workspaceId, turnId: turn.id }
        : undefined;
    });
  }

  turn(token: string, sessionId: string) {
    return turnState(this.sql, token, sessionId);
  }

  /**
   * The runtime's close. A task's close also ends the task (§9.3), in the
   * same transaction: its answer, or the turn's ending as its code, goes to
   * its caller. A delivery that died never closes; the dispatcher hands the
   * job out again.
   */
  close(token: string, sessionId: string, body: unknown) {
    const workspace = turnTokenWorkspace(token);
    const input = parse(closeBody, body);
    if (input.answer !== undefined && input.status !== 'completed')
      throw new AppError(400, 'invalid_request', 'only a completed turn carries an answer');
    if (
      input.answer !== undefined &&
      Buffer.byteLength(JSON.stringify(input.answer)) > AGENT_TASK_LIMITS.answerBytes
    )
      throw new AppError(413, 'quota_exceeded', "a task's answer exceeds 64 KiB");
    return inWorkspace(this.sql, workspace, async (tx) => {
      await lockTaskForEnding(tx, sessionId);
      const { status, closed, verified } = await closeTurn(tx, token, sessionId, {
        status: input.status as (typeof CLOSE_STATUSES)[number],
        errorCode: input.errorCode ?? null,
        durationMs: input.durationMs,
      });
      if (closed) {
        if (verified.access.kind === 'whatsapp') {
          await tx`update agent_whatsapp_inbox set body = null, provider_message_id = null
            where turn_id = ${verified.turn.id}`;
        } else if (verified.access.kind === 'task') {
          if (input.repaired)
            await tx`update agent_tasks set repaired = true where session_id = ${sessionId}`;
          await completeTask(
            tx,
            sessionId,
            input.status === 'completed' && input.answer !== undefined
              ? { status: 'completed', answer: input.answer }
              : {
                  status: 'failed',
                  code:
                    input.status === 'completed'
                      ? 'invalid_output'
                      : input.errorCode && TASK_CODES.has(input.errorCode)
                        ? input.errorCode
                        : TASK_CODES.has(input.status)
                          ? input.status
                          : 'failed',
                },
          );
        }
      }
      return { status };
    });
  }
}

/** A session's limits: the chat defaults, lowered where the session says so (§10.1). */
function sessionLimits(session: Pick<SessionRow, 'limits'>) {
  return { ...CHAT_LIMITS, ...session.limits };
}

/** What a session's turns have used so far, across every claim. */
async function sessionTotals(tx: Tx, sessionId: string) {
  const [sum] = await tx<{ steps: number; tool_calls: number; web_searches: number }[]>`
    select coalesce(sum(steps), 0)::int as steps, coalesce(sum(tool_calls), 0)::int as tool_calls,
      coalesce(sum(web_searches), 0)::int as web_searches
    from agent_turns where session_id = ${sessionId}`;
  return sum ?? { steps: 0, tool_calls: 0, web_searches: 0 };
}

/** A tool job's cause: a task's parent chain one hop on, or a chat's fresh one. */
async function toolCause(
  tx: Tx,
  binding: AgentBinding,
): Promise<{ cause: string[]; depth: number }> {
  if (!binding.task) return { cause: [], depth: 1 };
  const [task] = await tx<{ cause: string[]; cause_depth: number }[]>`
    select cause, cause_depth from agent_tasks where session_id = ${binding.sessionId}`;
  return { cause: task?.cause ?? [], depth: (task?.cause_depth ?? 0) + 1 };
}

/** The codes a task ends with (§9.3); any other ending is `failed`. */
const TASK_CODES = new Set<string>(AGENT_TASK_ERROR_CODES);

function toolError(code: string, message: string): RetainerToolResult {
  return { ok: false, error: { code, message } };
}
