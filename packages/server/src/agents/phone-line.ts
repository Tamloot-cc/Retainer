import type {
  Actor,
  AgentDefinition,
  CustomerActionResult,
  CustomerFinish,
} from '@retainer/shared';
import { isRuntimeCredential } from '../agent-runtime/tokens.js';
import { extendCallLease } from '../assignment-runtime/call-lease.js';
import { lockJobConfiguration } from '../assignment-runtime/delivery.js';
import type { AssignmentLease } from '../assignment-runtime/types.js';
import {
  customerUnauthorized,
  mintConversation,
  readAdmission,
  readConversation,
  verifyCustomerSecret,
} from '../channel-runtime/credentials.js';
import { workspaceZone } from '../channel-runtime/times.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { closeCall, lockCall, settleDial } from './call-end.js';
import { callActor } from './call-log.js';
import { type AgentCallRow, isAgentCall } from './call-view.js';
import type { AgentCalls } from './calls.js';
import type { AgentRuntime } from './runtime.js';
import { knownOnCall, PHONE_SECONDS, speakerSession } from './speaker.js';

/**
 * What the voice runtime asks of an agent's call (agents-rebuild-step-3 §6.1,
 * §6.4): to start speaking, to use a tool, and to end. The protocol is the one
 * voice agents use, with the same one-use admission and short-lived token.
 */

/** Leaves time for the answer within the voice runtime's one second. */
const CLAIM_MS = 800;
/** Waiting for the assignment's lock may take this long. */
const SETTLE_MS = 100;
/** Reading what is known of the person may take this long. The call is answered without it. */
const KNOWN_MS = 250;

export class PhoneLine {
  constructor(
    private readonly sql: Sql,
    readonly calls: AgentCalls,
    private readonly runtime: Pick<AgentRuntime, 'speakerTools' | 'onTheLine'>,
    private readonly speechAvailable: boolean,
  ) {}

  /** Whether a token or an admission is for an agent's call. It proves nothing yet. */
  async owns(workspaceId: string, id: string) {
    const [row] = await inWorkspace(
      this.sql,
      workspaceId,
      (tx) => tx`select 1 from customer_conversations where workspace_id=${workspaceId}
        and id=${id} and ${isAgentCall(tx)}`,
    );
    return !!row;
  }

  /** Picks the call up. Its one-use admission becomes a token that lasts as long as the call. */
  async claim(
    id: string,
    admission: string,
    credential: string | undefined,
    signal?: AbortSignal,
    /** The call Twilio's signed stream names. */
    callSid?: string,
  ) {
    if (!isRuntimeCredential(this.calls.options.voice.secret, credential))
      throw customerUnauthorized();
    const { workspaceId: ws, secret } = readAdmission(admission, id);
    const until = Date.now() + CLAIM_MS;
    const ensureTime = () => {
      if (signal?.aborted || Date.now() >= until)
        throw new AppError(503, 'customer_claim_timeout', 'The runtime could not start in time');
    };
    const check = (row: AgentCallRow | undefined) => {
      verifyCustomerSecret(row?.admission_hash ?? null, secret);
      if (
        !row?.run_id ||
        !row.assignment_id ||
        row.status !== 'ringing' ||
        row.hangup_reason ||
        (callSid && row.provider_call_sid && row.provider_call_sid !== callSid) ||
        row.admission_expires_at <= new Date() ||
        row.deadline <= new Date()
      )
        throw customerUnauthorized();
      return row;
    };
    const { lease, inbound, person } = await inWorkspace(this.sql, ws, async (tx) => {
      const [row] = await tx<AgentCallRow[]>`select * from customer_conversations
        where workspace_id=${ws} and id=${id} and ${isAgentCall(tx)}`;
      const call = check(row);
      return {
        lease: await leaseOf(tx, call),
        inbound: call.direction === 'inbound',
        person: call.caller_number,
      };
    });
    const [tools, known] = await Promise.all([
      this.runtime.speakerTools(lease),
      inbound ? this.known(lease, person) : [],
    ]);
    return inWorkspace(this.sql, ws, async (tx) => {
      await tx.unsafe(`set local statement_timeout = '${CLAIM_MS}ms'`);
      await lockSchemaShared(tx, ws);
      const row = check(await lockCall(tx, ws, id));
      const [version] = await tx<
        {
          name: string;
          definition: AgentDefinition;
          stopped: boolean;
          opening: string | null;
          brief: string | null;
        }[]
      >`select v.name,v.definition,j.state='stopped' as stopped,
          a.resolved_input->>'opening' as opening,a.resolved_input->>'brief' as brief
        from assignments j join agent_versions v on v.workspace_id=j.workspace_id
            and v.id=${row.agent_version_id}
          left join assignment_actions a on a.workspace_id=j.workspace_id and a.id=${row.assignment_action_id}
        where j.workspace_id=${ws} and j.id=${row.assignment_id}`;
      const phone = version?.definition.channels.phone;
      if (!phone || version.stopped) throw customerUnauthorized();
      const deadline =
        row.direction === 'outbound'
          ? // A call that rang has its full length from the moment it is answered.
            new Date(Date.now() + (phone.maxSeconds ?? PHONE_SECONDS) * 1000)
          : row.deadline;
      const session = await speakerSession(
        {
          name: version.name,
          phone,
          person: row.caller_number,
          ...(row.direction === 'outbound' && {
            outgoing: { brief: version.brief ?? '', opening: version.opening ?? '' },
          }),
          tools,
          deadline,
          timeZone: await workspaceZone(tx, ws),
          model: row.model,
          recording: this.records(phone),
        },
        known,
      );
      ensureTime();
      const token = mintConversation(ws, id);
      const [claimed] = await tx`update customer_conversations set status='open',
          admission_hash=null,token_hash=${token.hash},deadline=${deadline},
          provider_call_sid=coalesce(provider_call_sid,${callSid ?? null}),
          started_at=clock_timestamp()
        where id=${id} and status='ringing'
          and least(deadline,admission_expires_at)>clock_timestamp() returning id`;
      if (!claimed) throw customerUnauthorized();
      await extendCallLease(tx, ws, lease.runId, deadline);
      // The stream proves that the phone rang, also when Twilio's answer was lost. If the
      // assignment is busy the end of the call says it: nobody waits on the line for it.
      if (row.direction === 'outbound')
        await tx
          .savepoint(async (sp) => {
            const bounded = sp as unknown as Tx;
            await bounded.unsafe(`set local lock_timeout = '${SETTLE_MS}ms'`);
            await settleDial(bounded, { ...row, started_at: new Date() });
          })
          .catch(() => undefined);
      ensureTime();
      return { token: token.token, turn: row.turns, session };
    });
  }

  private records(phone: { record?: boolean | undefined }) {
    return phone.record !== false && this.speechAvailable;
  }

  /** What is known of who calls. Whatever goes wrong, the person on the phone gets an answer. */
  private async known(lease: AssignmentLease, person: string | null): Promise<unknown[]> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<unknown[]>((resolve) => {
      timer = setTimeout(resolve, KNOWN_MS, []);
    });
    const read = inWorkspace(this.sql, lease.workspaceId, async (tx) => {
      await tx.unsafe(`set local statement_timeout = '${KNOWN_MS}ms'`);
      return knownOnCall(tx, { workspaceId: lease.workspaceId, jobId: lease.jobId, person });
    }).catch(() => []);
    return Promise.race([read, late]).finally(() => clearTimeout(timer));
  }

  /** The call a token is for, locked, while it lasts and for the minute it has to end in. */
  private withToken<T>(
    id: string,
    token: string,
    operation: (tx: Tx, row: AgentCallRow) => Promise<T>,
    finishing: boolean,
  ) {
    const { workspaceId: ws, secret } = readConversation(token, id);
    return inWorkspace(this.sql, ws, async (tx) => {
      await lockSchemaShared(tx, ws);
      await lockJobConfiguration(tx, ws);
      const row = await lockCall(tx, ws, id);
      verifyCustomerSecret(row?.token_hash ?? null, secret);
      if (
        !row ||
        row.deadline.getTime() + (finishing ? 60_000 : 0) <= Date.now() ||
        (!finishing && row.status !== 'open')
      )
        throw customerUnauthorized();
      return operation(tx, row);
    });
  }

  /** A tool the voice asks for. The call's row is free again while it is carried out. */
  async action(
    id: string,
    token: string,
    tool: string,
    key: string,
    input: unknown,
  ): Promise<CustomerActionResult> {
    const lease = await this.withToken(
      id,
      token,
      async (tx, row) => (row.hangup_reason ? null : leaseOf(tx, row)),
      false,
    );
    // Nobody is there to hear it: a mailbox answered, or the assignment was stopped.
    if (!lease) return { outcome: 'refused', reason: 'The call is ending.' };
    try {
      return await this.runtime.onTheLine(lease, { key, tool, input });
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      if (error.code === 'stale_lease') throw customerUnauthorized();
      // Its agent was paused, or its member lost access: nothing new happens on this call.
      if (error.status < 500 && error.code !== 'idempotency_conflict')
        return { outcome: 'refused', reason: error.message };
      throw error;
    }
  }

  /** The recording's parts and its end, for as long as this agent keeps recordings. */
  recording<T>(
    id: string,
    token: string,
    keep: (
      tx: Tx,
      call: { id: string; workspace: string; startedAt: Date; actor: Actor },
    ) => Promise<T>,
  ) {
    return this.withToken(
      id,
      token,
      async (tx, row) => {
        const [version] = await tx<{ name: string; definition: AgentDefinition }[]>`
          select name,definition from agent_versions where workspace_id=${row.workspace_id}
            and id=${row.agent_version_id}`;
        const phone = version?.definition.channels.phone;
        if (row.status !== 'open' || !row.started_at || !phone || !this.records(phone))
          throw customerUnauthorized();
        return keep(tx, {
          id: row.id,
          workspace: row.workspace_id,
          startedAt: row.started_at,
          actor: callActor(row, version.name),
        });
      },
      true,
    );
  }

  /** The voice runtime's word that the call is over, and what was said. */
  finish(id: string, token: string, finish: CustomerFinish) {
    return this.withToken(
      id,
      token,
      async (tx, row) => {
        const ended = row.finish
          ? row
          : await closeCall(tx, row, { outcome: finish.outcome, finish });
        if (!ended?.finish) throw customerUnauthorized();
        return { outcome: ended.finish.outcome, eventId: ended.event_id };
      },
      true,
    );
  }
}

/** The call's own lease, under which its tools run. */
async function leaseOf(tx: Tx, row: AgentCallRow): Promise<AssignmentLease> {
  const [run] = await tx<{ fence: string }[]>`select fence::text as fence from assignment_runs
    where workspace_id=${row.workspace_id} and id=${row.run_id} and kind='call' and state='leased'`;
  if (!run || !row.assignment_id || !row.run_id) throw customerUnauthorized();
  return {
    workspaceId: row.workspace_id,
    jobId: row.assignment_id,
    runId: row.run_id,
    fence: run.fence,
  };
}
