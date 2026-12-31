import { AGENT_PAGE_LINK, type pageLinkInputSchema } from '@retainer/shared';
import { z } from 'zod';
import type { AssignmentLease, JobAction } from '../assignment-runtime/types.js';
import type { Sql } from '../db/client.js';
import { inWorkspace, lockSchemaShared, type Tx } from '../db/tx.js';
import { AppError } from '../errors.js';
import { pageAddress } from '../page-address.js';
import { type AuthorizeRecord, issuePageLink, sharedPageLink } from '../pages/service.js';
import { followMerges } from '../records/participant-matches.js';
import { getSchema } from '../schema/compiled.js';

type PageLinkInput = z.infer<typeof pageLinkInputSchema>;
const kept = z.object({ id: z.uuid() });

const noRecord = () =>
  new AppError(
    422,
    'invalid_input',
    'There is no record with this ID, so the page has nothing to show.',
  );

/** What a test gets in place of an address. It has the shape of one and opens nothing. */
const madeUp = (origin: string) => pageAddress(origin, 'a-test-makes-no-link'.padEnd(43, '-'));

/**
 * Links to published pages (agents-rebuild-step-5 §4.1). An address is a key to
 * its page, so the log keeps the link's ID and the address is read again each
 * time a result is shown to whoever asked for it.
 */
export class AgentPages {
  constructor(
    private readonly sql: Sql,
    private readonly origin: string | undefined,
  ) {}

  private async scope(tx: Tx, lease: AssignmentLease) {
    const [job] = await tx<{ name: string }[]>`select v.name from assignments j
      join agent_versions v on v.workspace_id=j.workspace_id and v.id=j.version_id
      where j.workspace_id=${lease.workspaceId} and j.id=${lease.jobId}`;
    return {
      tx,
      caller: {
        workspaceId: lease.workspaceId,
        actor: { type: 'agent' as const, id: lease.jobId, name: job?.name ?? 'Agent' },
        scopes: ['write' as const],
      },
      schema: await getSchema(tx, lease.workspaceId),
    };
  }

  private live = (tx: Tx, workspaceId: string): AuthorizeRecord => {
    return async (record) => {
      const [current] = await followMerges(tx, workspaceId, [record]);
      if (!current || current.deleted_at) throw noRecord();
      return current.id;
    };
  };

  /** The page and its record, in the order a member's edit takes them: before the assignment. */
  async lock(tx: Tx, workspaceId: string, { page, record }: PageLinkInput) {
    if (record) {
      const [current] = await followMerges(tx, workspaceId, [record]);
      if (current) await tx`select 1 from records where id=${current.id} for key share`;
    }
    await tx`select 1 from pages where id=${page} for no key update`;
  }

  async issue(tx: Tx, lease: AssignmentLease, input: PageLinkInput) {
    if (!this.origin)
      throw new AppError(
        422,
        'channel_unavailable',
        'Pages have no address on this installation. An operator sets one up.',
      );
    const { id } = await issuePageLink(
      await this.scope(tx, lease),
      input.page,
      input,
      this.origin,
      this.live(tx, lease.workspaceId),
    );
    return { id };
  }

  /** The same action with its address, for the model or the code that asked for it. */
  async shown(lease: AssignmentLease, action: JobAction): Promise<JobAction> {
    const { origin } = this;
    if (action.operation !== AGENT_PAGE_LINK || action.status !== 'done' || !origin) return action;
    if (action.held)
      return { ...action, result: { ...kept.parse(action.result), url: madeUp(origin) } };
    const { id } = kept.parse(action.result);
    try {
      return await inWorkspace(this.sql, lease.workspaceId, async (tx) => {
        await lockSchemaShared(tx, lease.workspaceId);
        const { url } = await sharedPageLink(
          await this.scope(tx, lease),
          id,
          origin,
          this.live(tx, lease.workspaceId),
        );
        return { ...action, result: { id, url } };
      });
    } catch (error) {
      // Stopped or unpublished since: there is no address to give.
      if (!(error instanceof AppError)) throw error;
      return { ...action, status: 'failed', error_code: error.code, result: { id } };
    }
  }
}
