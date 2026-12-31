import {
  type AgentMailProvider,
  type EmailReplyInput,
  type EmailSendInput,
  RESEND_INBOX_REGISTRATION_ID,
} from '@retainer/shared';
import { readAction, refuseReserved } from '../assignment-runtime/actions.js';
import { admitJob } from '../assignment-runtime/authority.js';
import {
  type AssignmentLease,
  type JobAccountBinding,
  type JobAction,
  type JobActionOutcome,
  type JobDispatch,
  type JobGrantCeiling,
  type JobTest,
  type JobThreadIdentity,
  type Json,
  jobThreadAccount,
} from '../assignment-runtime/types.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import type { RuntimeCatalog } from '../extension-runtime/availability.js';
import type { ExtensionQueue } from '../extension-runtime/queue.js';
import { installedTools } from '../extensions/tools.js';
import { normalizeEmail } from '../records/derive.js';
import { threadMessages } from '../sources/assignment-messages.js';
import { jobToolBinding, jobToolGrant, jobToolReady } from './tool-contracts.js';
import { extensionToolQueue } from './tool-queue.js';

/**
 * Email for agents (agents-rebuild-step-1 §4.1): one adapter per provider. This
 * file is the only place a provider's name appears. The agent sees `email_send`
 * and `email_reply` whatever the mailbox.
 */

/** An outside service: how a request leaves, and what can be learned about one that did. */
export type OutsideService = {
  /** Runs in the transaction that grants the dispatch, such as claiming a mail thread. */
  prepare?(tx: Tx, lease: AssignmentLease, action: JobAction): Promise<JobDispatch>;
  perform?(action: JobAction): Promise<JobActionOutcome>;
  /**
   * In place of `prepare` and `perform`, for a service that grants and settles
   * its own dispatch, as the extension queue does. Returns the action as it stands,
   * at `until` at the latest: a pending one is asked for again.
   */
  dispatch?(
    lease: AssignmentLease,
    action: JobAction,
    until: number,
    /** Set for a test, whose grant is undone and whose request never leaves. */
    hold?: HoldGrant,
  ): Promise<JobAction>;
  /** Looks for a request that may have arrived. Null when nothing can be established. */
  find?(action: JobAction): Promise<JobActionOutcome | null>;
  /** The provider recognizes a repeated request by the action's ID, so it may be sent again. */
  repeatable?: boolean;
};

/** Takes the grant of a dispatch, made in a transaction it may undo. */
export type HoldGrant = (tx: Tx, grant: (tx: Tx) => Promise<JobAction>) => Promise<JobAction>;

/** The email a test pretends came in. No event and no thread is behind it. */
export type PretendEmail = NonNullable<JobTest['email']>;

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
    pretend?: PretendEmail,
  ): Promise<ResolvedMail>;
  /** The synced messages on the threads an assignment owns, oldest first. */
  conversation(
    tx: Tx,
    workspaceId: string,
    account: JobAccountBinding,
    address: { threads: string[]; messageIds: string[] },
  ): Promise<MailMessage[]>;
  /** An email this mailbox received, by its event, for a test to start from. */
  received(
    tx: Tx,
    workspaceId: string,
    account: JobAccountBinding,
    eventId: string,
  ): Promise<{ record: string | null } | undefined>;
  /** The address an imported email is from, read from its stored text. */
  sender?(body: string): string | undefined;
  /** Sends from a reserved action. */
  service: OutsideService;
};
export type Mailboxes = Partial<Record<AgentMailProvider, MailAdapter>>;

export const adapterFor = (mailboxes: Mailboxes, account: JobAccountBinding) =>
  Object.values(mailboxes).find(
    (adapter) => (adapter.accountProvider ?? adapter.provider) === account.provider,
  );

/** A made-up email's text, headed as an imported one's is. */
export const pretendBody = ({ from, subject, text }: Omit<PretendEmail, 'eventId'>) =>
  `From: ${from}\nReply goes to: ${from}\nSubject: ${subject}\n\n${text}`;

const invalid = (message: string, details?: Record<string, unknown>) =>
  new AppError(422, 'invalid_input', message, details);

/** The address in the From line an imported email starts with. */
export function senderAddress(body: string) {
  const line = body
    .split('\n\n', 1)[0]
    ?.split('\n')
    .find((entry) => entry.startsWith('From: '));
  const raw = line?.slice('From: '.length).trim();
  const address = raw && (/<([^<>]+)>\s*$/.exec(raw)?.[1]?.trim() ?? raw);
  return address?.includes('@') ? normalizeEmail(address) : undefined;
}

/** The person an email is from, when its import matched exactly one record to the address. */
export async function emailSender(tx: Tx, workspaceId: string, eventId: string, address: string) {
  const people = await tx<{ id: string }[]>`select distinct record_id as id from event_links
    where workspace_id=${workspaceId} and event_id=${eventId} and link='participant'
      and handle=${address} and record_id is not null and private_to_user is null`;
  return people.length === 1 ? (people[0]?.id ?? null) : null;
}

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
export function queueService(
  sql: Sql,
  catalog: RuntimeCatalog,
  queue: ExtensionQueue,
  wake?: () => Promise<void>,
) {
  const tools = extensionToolQueue(catalog, queue);
  return {
    async dispatch(lease: AssignmentLease, action: JobAction, until: number, hold?: HoldGrant) {
      if (hold)
        return inWorkspace(sql, lease.workspaceId, (tx) =>
          hold(tx, (inner) => tools.retry(inner, lease, action)),
        );
      const queued = await inWorkspace(sql, lease.workspaceId, (tx) =>
        tools.retry(tx, lease, action),
      );
      if (queued.status !== 'pending') return queued;
      await wake?.();
      for (;;) {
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
        if (now.status !== 'pending' || Date.now() + 500 > until) return now;
        await new Promise((resolve) => setTimeout(resolve, 500));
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

  const resendInbox: MailAdapter = {
    provider: 'resend_inbox',
    accountProvider: 'resend-inbox',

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
    async resolve(tx, workspaceId, account, request, pretend) {
      if (request.tool === 'email_send') {
        const { to, subject, text, html } = request.input;
        const [address] = to;
        if (!address || to.length > 1)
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
      // The event's ID, or the reply reference printed in the email, which is all
      // the model has for a message it reads in the conversation.
      const { replyTo, text } = request.input;
      if (pretend?.eventId === replyTo)
        return {
          operation: 'inbox_reply',
          input: { replyReference: replyTo, body: text },
          recipients: [normalizeEmail(pretend.from)],
        };
      const [target] = await tx<
        { item_id: string; account_id: string; thread_id: string | null; body: string }[]
      >`select i.id as item_id,i.account_id,i.thread_id,b.body from source_revisions r
          join source_items i on i.workspace_id=r.workspace_id and i.id=r.item_id
          join source_bindings s on s.workspace_id=i.workspace_id and s.account_id=i.account_id
          join event_bodies b on b.workspace_id=r.workspace_id and b.event_id=r.event_id
        where r.workspace_id=${workspaceId} and r.is_current
          and (r.event_id=${replyTo} or r.item_id=${replyTo})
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
    sender: senderAddress,
    async received(tx, workspaceId, account, eventId) {
      const [email] = await tx<{ body: string; address: string | null }[]>`
        select b.body,x.settings->>'address' as address from source_revisions r
          join source_items i on i.workspace_id=r.workspace_id and i.id=r.item_id
          join source_bindings s on s.workspace_id=i.workspace_id and s.account_id=i.account_id
          join extension_installations x on x.workspace_id=s.workspace_id and x.id=s.installation_id
          join event_bodies b on b.workspace_id=r.workspace_id and b.event_id=r.event_id
          join records e on e.workspace_id=r.workspace_id and e.id=r.event_id and e.deleted_at is null
        where r.workspace_id=${workspaceId} and r.is_current and r.event_id=${eventId}
          and i.state='live' and x.id=${account.installationId} and s.connection_id is null`;
      const from = email && senderAddress(email.body);
      // What the inbox sent itself was not received.
      if (!from || (email.address && normalizeEmail(email.address) === from)) return;
      return { record: await emailSender(tx, workspaceId, eventId, from) };
    },
    service,
  };
  return { resend_inbox: resendInbox };
}
