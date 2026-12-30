import { gmailRegistrationId } from '@retainer/extension/gmail-provider';
import {
  type AgentMailProvider,
  type EmailReplyInput,
  type EmailSendInput,
  RESEND_INBOX_REGISTRATION_ID,
} from '@retainer/shared';
import type { Sql } from '../db/client.js';
import { inWorkspace, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import type { StoredBindingPlan } from '../extension-runtime/bindings.js';
import type { ExtensionQueue } from '../extension-runtime/queue.js';
import { installedTools } from '../extensions/tools.js';
import { readAction, refuseReserved } from '../job-runtime/actions.js';
import { admitJob } from '../job-runtime/authority.js';
import {
  type JobAccountBinding,
  type JobAction,
  type JobActionOutcome,
  type JobDispatch,
  type JobGrantCeiling,
  type JobLease,
  type JobThreadIdentity,
  type Json,
  jobThreadAccount,
} from '../job-runtime/types.js';
import { jobExtensionTools } from '../jobs/extension-tools.js';
import { jobToolBinding, jobToolGrant, jobToolReady } from '../jobs/tool-contracts.js';
import { normalizeEmail } from '../records/derive.js';
import { getSchema } from '../schema/compiled.js';
import { gmailReplyTarget } from '../sources/gmail-compose.js';
import { threadMessages } from '../sources/job-messages.js';

/**
 * Email for agents (agents-rebuild-step-1 §4.1): one adapter per provider. This
 * file is the only place a provider's name appears. The agent sees `email_send`
 * and `email_reply` whatever the mailbox.
 */

/** An outside service: how a request leaves, and what can be learned about one that did. */
export type OutsideService = {
  /** Runs in the transaction that grants the dispatch, such as claiming a mail thread. */
  prepare?(tx: Tx, lease: JobLease, action: JobAction): Promise<JobDispatch>;
  perform?(action: JobAction): Promise<JobActionOutcome>;
  /**
   * In place of `prepare` and `perform`, for a service that grants and settles
   * its own dispatch, as the extension queue does. Returns the action as it stands.
   */
  dispatch?(lease: JobLease, action: JobAction): Promise<JobAction>;
  /** Looks for a request that may have arrived. Null when nothing can be established. */
  find?(action: JobAction): Promise<JobActionOutcome | null>;
  /** The provider recognizes a repeated request by the action's ID, so it may be sent again. */
  repeatable?: boolean;
};

export type MailRequest =
  { tool: 'email_send'; input: EmailSendInput } | { tool: 'email_reply'; input: EmailReplyInput };

/** A mail tool call as the provider takes it, resolved when the decision is saved. */
export type ResolvedMail = {
  /** The provider's own tool. */
  operation: string;
  input: Json;
  resolvedInput?: Json;
  /** Every address the mail reaches, normalized. */
  recipients: string[];
  /** The thread a reply goes into. */
  thread?: { identity: JobThreadIdentity; messageIds: string[] };
};

/** One synced message of a thread the assignment owns. */
export type MailMessage = {
  providerMessageId: string | null;
  eventId: string;
  at: Date;
  title: string | null;
  text: string;
};

export type Mailbox = {
  account: JobAccountBinding;
  /** Current send tools, resolved again at claim. */
  tools: JobGrantCeiling['tools'];
  label: string | null;
};

export type MailAdapter = {
  /** Provider name used by the extension when it differs from the definition. */
  accountProvider?: string;
  provider: AgentMailProvider;
  /** A member's mailbox can be named only by that member. A workspace mailbox by any Editor. */
  owner: 'member' | 'workspace';
  /** Whether a send can be looked up after its answer was lost (§5.3). */
  lookup: boolean;
  /** Whether the provider recognizes a repeated key, so a lost send may be repeated. */
  repeatKey: boolean;
  /** The mailbox a definition names as it stands now, or nothing when it cannot send. */
  mailbox(tx: Tx, workspaceId: string, accountId: string): Promise<Mailbox | undefined>;
  resolve(
    tx: Tx,
    workspaceId: string,
    account: JobAccountBinding,
    request: MailRequest,
  ): Promise<ResolvedMail>;
  /** The synced messages on the threads an assignment owns, oldest first. */
  conversation(
    tx: Tx,
    workspaceId: string,
    account: JobAccountBinding,
    address: { threads: string[]; messageIds: string[] },
  ): Promise<MailMessage[]>;
  /** Sends from a reserved action. */
  service: OutsideService;
};
export type Mailboxes = Partial<Record<AgentMailProvider, MailAdapter>>;

export const adapterFor = (mailboxes: Mailboxes, account: JobAccountBinding) =>
  Object.values(mailboxes).find(
    (adapter) => (adapter.accountProvider ?? adapter.provider) === account.provider,
  );

const invalid = (message: string, details?: Record<string, unknown>) =>
  new AppError(422, 'invalid_input', message, details);

/** The addresses the header of an imported email says a reply goes to. */
function replyAddresses(body: string) {
  const line = body
    .split('\n\n', 1)[0]
    ?.split('\n')
    .find((entry) => entry.startsWith('Reply goes to: '));
  return (
    line
      ?.slice('Reply goes to: '.length)
      .replace(/"(?:\\.|[^"\\])*"(?=\s*<)/g, '')
      .split(',')
      .map((address) => {
        const raw = address.trim();
        return /^[^<>]*<([^<>]+)>$/.exec(raw)?.[1]?.trim() ?? raw;
      })
      .filter(Boolean) ?? []
  );
}

/**
 * Sends through the extension queue, which grants the dispatch when it claims
 * the tool's job and settles it when the tool returns. A result that arrives
 * after this run lost its lease still settles the action, as a receipt.
 */
function queueService(
  sql: Sql,
  catalog: RuntimeCatalog,
  queue: ExtensionQueue,
  wake?: () => Promise<void>,
) {
  const tools = jobExtensionTools(catalog, queue);
  const read = (lease: JobLease, id: string) =>
    inWorkspace(sql, lease.workspaceId, (tx) => readAction(tx, lease.workspaceId, lease.jobId, id));
  return {
    async dispatch(lease: JobLease, action: JobAction) {
      const queued = await inWorkspace(sql, lease.workspaceId, (tx) =>
        tools.retry(tx, lease, action),
      );
      if (queued.status !== 'pending') return queued;
      await wake?.();
      for (let waited = 0; ; waited += 500) {
        const now = await inWorkspace(sql, lease.workspaceId, async (tx) => {
          await admitJob(tx, lease);
          const current = await readAction(tx, lease.workspaceId, lease.jobId, action.id, true);
          if (
            current.status !== 'pending' ||
            current.dispatch_state !== 'reserved' ||
            !current.extension_job_id
          )
            return current;
          // The tool's job ended before it was granted: nothing left.
          const [ended] = await tx<{ code: string | null }[]>`select code from extension_jobs
            where workspace_id=${lease.workspaceId} and id=${current.extension_job_id}
              and status in ('failed','cancelled')`;
          if (!ended) return current;
          // It never left, so its charge comes back.
          return refuseReserved(tx, current, ended.code ?? 'tool_failed');
        });
        if (now.status !== 'pending') return now;
        await new Promise((resolve) => setTimeout(resolve, 500));
        // The lease ends the wait: `admitJob` above throws once it is gone.
        if (waited > 15 * 60_000) return read(lease, action.id);
      }
    },
  } satisfies OutsideService;
}

/** The two mailboxes step 1 supports, sending through their installed extensions. */
export function extensionMailboxes(
  sql: Sql,
  catalog: RuntimeCatalog,
  queue: ExtensionQueue,
  wake?: () => Promise<void>,
): Mailboxes {
  const service = queueService(sql, catalog, queue, wake);
  const sendTools = async (tx: Tx, installationId: string, names: readonly string[]) =>
    (await installedTools(tx, catalog)).filter(
      (tool) =>
        tool.installationId === installationId &&
        names.includes(tool.name) &&
        tool.effect === 'send' &&
        jobToolReady(tool),
    );

  const gmail: MailAdapter = {
    provider: 'gmail',
    owner: 'member',
    // Gmail has no lookup of a send in this code. The draft is its repeat key: Gmail
    // removes a draft as it sends it, inside the queue's own attempt, never across runs.
    lookup: false,
    repeatKey: false,
    async mailbox(tx, workspaceId, accountId) {
      const [connection] = await tx<
        {
          id: string;
          installation_id: string;
          owner_id: string;
          generation: number;
          label: string | null;
        }[]
      >`select c.id,c.installation_id,c.owner_id,c.generation,
          coalesce(c.settings->>'email',c.settings->>'address') as label
        from extension_connections named
        join extension_connections c on c.workspace_id=named.workspace_id
          and c.installation_id=named.installation_id and c.owner_id=named.owner_id
          and (named.state='disconnected' or c.id=named.id)
        join extension_installations i on i.workspace_id=c.workspace_id and i.id=c.installation_id
        where named.workspace_id=${workspaceId} and named.id=${accountId} and c.state='active'
          and i.state='active' and i.registration_id=${gmailRegistrationId}`;
      if (!connection) return;
      const tools = await sendTools(tx, connection.installation_id, ['gmail_send_email']);
      const [tool] = tools;
      if (!tool) return;
      return {
        account: jobToolBinding(tool, connection, connection.owner_id),
        tools: tools.map(jobToolGrant),
        label: connection.label,
      };
    },
    async resolve(tx, workspaceId, account, request) {
      if (!account.connectionId) throw invalid('This agent has no Gmail mailbox.');
      const { input } = request;
      let to = input.to?.map(normalizeEmail) ?? [];
      const cc = input.cc?.map(normalizeEmail) ?? [];
      let reply: { messageId: string; threadId: string } | null = null;
      if (request.tool === 'email_reply') {
        const [installation] = await tx<{ bindings: StoredBindingPlan | null }[]>`
          select bindings from extension_installations where id=${account.installationId}`;
        reply = await gmailReplyTarget(
          tx,
          workspaceId,
          await getSchema(tx, workspaceId),
          installation?.bindings ?? null,
          account.connectionId,
          request.input.replyTo,
        );
        if (!to.length) {
          const [delivery] = await tx<
            { senders: string[] | null }[]
          >`select senders from gmail_deliveries
            where workspace_id=${workspaceId} and connection_id=${account.connectionId}
              and message_id=${request.input.replyTo} order by provider_message_id limit 1`;
          to = delivery?.senders ?? [];
        }
        if (!to.length)
          throw invalid('Pass `to`: the sender of this email is not recorded on its event.');
      }
      const body = input.text;
      const subject = input.subject;
      return {
        operation: 'gmail_send_email',
        // Gmail sends plain text. `html` is left out.
        input: {
          to: to.map((email) => ({ email })),
          ...(cc.length && { cc: cc.map((email) => ({ email })) }),
          ...(subject !== undefined && { subject }),
          body,
          ...(request.tool === 'email_reply' && { replyTo: request.input.replyTo }),
        },
        resolvedInput: { to, cc, body, ...(subject !== undefined && { subject }), reply },
        recipients: [...to, ...cc],
        ...(reply && {
          thread: {
            identity: {
              provider: account.provider,
              accountId: jobThreadAccount(account),
              providerThreadId: reply.threadId,
            },
            messageIds: [],
          },
        }),
      };
    },
    conversation(tx, workspaceId, account, { threads }) {
      return tx<MailMessage[]>`select d.provider_message_id as "providerMessageId",
          d.message_id as "eventId",b.occurred_at as at,r.label as title,b.body as text
        from gmail_deliveries d
          join event_bodies b on b.workspace_id=d.workspace_id and b.event_id=d.message_id
          join records r on r.workspace_id=d.workspace_id and r.id=d.message_id
            and r.deleted_at is null
        where d.workspace_id=${workspaceId} and d.connection_id=${account.connectionId}
          and d.provider_thread_id=any(${threads}::text[]) order by b.occurred_at,d.message_id`;
    },
    service,
  };

  const resendInbox: MailAdapter = {
    provider: 'resend_inbox',
    accountProvider: 'resend-inbox',
    owner: 'workspace',
    lookup: false,
    // Resend recognizes a repeated idempotency key for 24 hours, and the inbox extension
    // sends every attempt of one tool job under one key. A new run cannot reuse it: the
    // queue never reruns a tool job that entered its handler. So a lost send stays unknown.
    repeatKey: false,
    async mailbox(tx, workspaceId, accountId) {
      const [installation] = await tx<{ id: string; label: string | null }[]>`
        select id,settings->>'address' as label from extension_installations
        where workspace_id=${workspaceId} and id=${accountId} and state='active'
          and registration_id=${RESEND_INBOX_REGISTRATION_ID}`;
      if (!installation) return;
      const tools = await sendTools(tx, installation.id, ['inbox_send_email', 'inbox_reply']);
      const [tool] = tools;
      if (!tool || tools.length !== 2) return;
      return {
        account: jobToolBinding(tool),
        tools: tools.map(jobToolGrant),
        label: installation.label,
      };
    },
    async resolve(tx, workspaceId, account, request) {
      if (request.tool === 'email_send') {
        const { to, cc, subject, text, html } = request.input;
        const [address] = to;
        if (!address || to.length > 1 || cc?.length)
          throw invalid(
            'This mailbox sends to one recipient: pass one address in `to` and no `cc`.',
          );
        const recipient = normalizeEmail(address);
        const mail: ResolvedMail = {
          operation: 'inbox_send_email',
          input: { to: recipient, subject, body: text, ...(html !== undefined && { html }) },
          recipients: [recipient],
        };
        return mail;
      }
      const { replyTo, text, to, cc, subject } = request.input;
      if (to || cc || subject)
        throw invalid(
          'A reply from this mailbox goes to the address the email names and keeps its subject: leave out `to`, `cc` and `subject`.',
        );
      const [target] = await tx<
        { item_id: string; account_id: string; thread_id: string | null; body: string }[]
      >`select i.id as item_id,i.account_id,i.thread_id,b.body from source_revisions r
          join source_items i on i.workspace_id=r.workspace_id and i.id=r.item_id
          join source_bindings s on s.workspace_id=i.workspace_id and s.account_id=i.account_id
          join event_bodies b on b.workspace_id=r.workspace_id and b.event_id=r.event_id
        where r.workspace_id=${workspaceId} and r.event_id=${replyTo} and r.is_current
          and i.state='live' and s.installation_id=${account.installationId}
          and s.connection_id is null`;
      if (!target)
        throw invalid('`replyTo` must be an email in this agent’s mailbox.', { replyTo });
      const recipients = replyAddresses(target.body).map(normalizeEmail);
      return {
        operation: 'inbox_reply',
        // The inbox extension replies in plain text. `html` is left out.
        input: { replyReference: target.item_id, body: text },
        recipients,
        ...(target.thread_id && {
          thread: {
            identity: {
              provider: account.provider,
              accountId: jobThreadAccount(account),
              providerThreadId: target.thread_id,
            },
            messageIds: await threadMessages(tx, workspaceId, target.account_id, target.thread_id),
          },
        }),
      };
    },
    conversation(tx, workspaceId, account, { threads, messageIds }) {
      // A send that started a thread is known by its message until the import lists the thread.
      return tx<MailMessage[]>`with mine as (
          select i.id,i.account_id,i.thread_id,
            substring(i.external_id from length(i.thread_id)+2) as message_id
          from source_bindings s join source_items i
            on i.workspace_id=s.workspace_id and i.account_id=s.account_id
          where s.workspace_id=${workspaceId} and s.installation_id=${account.installationId}
            and s.connection_id is null and i.state='live' and i.thread_id is not null)
        select m.message_id as "providerMessageId",v.event_id as "eventId",b.occurred_at as at,
          r.label as title,b.body as text
        from mine m join source_revisions v on v.item_id=m.id and v.is_current
          join event_bodies b on b.workspace_id=${workspaceId} and b.event_id=v.event_id
          join records r on r.workspace_id=${workspaceId} and r.id=v.event_id and r.deleted_at is null
        where m.thread_id=any(${threads}::text[]) or m.thread_id in (
          select o.thread_id from mine o where o.message_id=any(${messageIds}::text[]))
        order by b.occurred_at,v.event_id`;
    },
    service,
  };
  return { gmail, resend_inbox: resendInbox };
}
