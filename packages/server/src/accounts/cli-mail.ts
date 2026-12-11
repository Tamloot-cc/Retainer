import { z } from 'zod';
import type { CliIdentity } from '../db/cli.js';
import { enqueueMail } from '../db/mail.js';
import type { Tx } from '../db/tx.js';
import { AppError, notFound } from '../errors.js';

export type CliTarget = { workspaceId: string } | { organizationId: string };
export type RemoteRequest = { reason?: string; mailEnabled?: boolean };

export function requireMail(enabled: boolean | undefined) {
  if (!enabled)
    throw new AppError(409, 'email_not_configured', 'Outbound email is not configured.');
}

export async function queueCliRequest(
  tx: Tx,
  identity: CliIdentity,
  target: CliTarget,
  request: RemoteRequest,
  input: {
    operation: string;
    origin: string;
    url: string;
    expiresAt?: string;
  },
) {
  requireMail(request.mailEnabled);
  const reason = request.reason?.trim();
  if (!reason || reason.length > 1000)
    throw new AppError(
      400,
      'reason_required',
      'Give a reason of up to 1000 characters with --reason.',
    );
  const [login] = await tx<{ machine_name: string; email: string; target: string }[]>`
    select l.machine_name,u.email,
      ${'workspaceId' in target ? tx`(select name from workspaces where id=${target.workspaceId})` : tx`(select name from organizations where id=${target.organizationId})`} as target
    from cli_logins l join users u on u.id=l.user_id
    where l.id=${identity.loginId} and u.id=${identity.userId} and l.revoked_at is null
      and u.email_verified and u.disabled_at is null`;
  if (!login)
    throw new AppError(
      403,
      'verified_email_required',
      'Verify your account email to receive CLI requests.',
    );
  await enqueueMail(tx, {
    recipient: login.email,
    subject: `Retainer approval in ${login.target}`,
    body:
      `Retainer CLI on ${login.machine_name} asks you to ${input.operation} in ${login.target}.\nReason: ${reason}` +
      (input.expiresAt ? `\nExpires: ${input.expiresAt}` : ''),
    link: input.url,
    accountLink: `${input.origin}/app/account#cli-${identity.loginId}`,
  });
}

// Each screen supplies identifiers only. The installed web routes and public origin determine the destination.
const target = z.uuid();
export const remoteScreen = z.discriminatedUnion('screen', [
  z.strictObject({
    screen: z.enum(['extension install', 'extension configure', 'extension upgrade']),
    target,
  }),
  z.strictObject({
    screen: z.enum(['job-plan approve', 'job-plan withdraw']),
    target,
    version: z.uuid(),
  }),
  z.strictObject({ screen: z.literal('job bulk-prepare'), target, review: z.uuid() }),
  z.strictObject({
    screen: z.literal('routine approve'),
    target,
    version: z.union([z.uuid(), z.string().regex(/^[0-9]+$/)]).optional(),
  }),
  z.strictObject({
    screen: z.enum(['review', 'build prepare', 'record delete', 'routine run', 'enrollment start']),
    target,
  }),
  z.strictObject({ screen: z.literal('record merge'), target, merged: z.uuid() }),
]);

type RemoteScreen = z.infer<typeof remoteScreen>;

export function screenPath(screen: RemoteScreen, workspaceId: string, slug: string) {
  const prefix = `/app/w/${encodeURIComponent(slug)}/`;
  switch (screen.screen) {
    case 'extension install':
      return `${prefix}extensions/new/${screen.target}`;
    case 'extension configure':
      return `${prefix}extensions/${screen.target}/bindings`;
    case 'extension upgrade':
      return `${prefix}extensions/${screen.target}/upgrade`;
    case 'job-plan approve':
    case 'job-plan withdraw':
      return `${prefix}jobs/plans/${screen.target}?version=${screen.version}`;
    case 'job bulk-prepare':
      return `${prefix}jobs/plans/${screen.target}?bulkReview=${screen.review}`;
    case 'routine approve':
      return `${prefix}routines/${screen.target}${screen.version ? `?version=${screen.version}` : ''}`;
    case 'record delete':
      return `/app/record-actions/${workspaceId}/${screen.target}/delete`;
    case 'record merge':
      return `/app/record-actions/${workspaceId}/${screen.target}/merge/${screen.merged}`;
    case 'build prepare':
      return `/app/builds/${workspaceId}/${screen.target}`;
    case 'routine run':
    case 'enrollment start':
      return `/app/routine-actions/${workspaceId}/${screen.target}`;
    case 'review':
      return `${prefix}jobs/${screen.target}`;
  }
}

/**
 * The expiry of the review a screen opens, for the email, or undefined for a
 * screen without one. `scoped` runs each read in the workspace's row-level scope.
 */
export async function screenExpiry(
  tx: Tx,
  screen: RemoteScreen,
  personId: string,
  scoped: <T>(read: () => Promise<T>) => Promise<T>,
) {
  const expiry = async (read: () => Promise<{ expires_at: Date }[]>) => {
    const [row] = await scoped(read);
    if (!row) throw notFound('review');
    return row.expires_at;
  };
  switch (screen.screen) {
    case 'job bulk-prepare':
      return expiry(
        () =>
          tx`select expires_at from job_bulk_reviews where id=${screen.review} and plan_id=${screen.target} and requester_id=${personId}`,
      );
    case 'build prepare':
      return expiry(
        () => tx`select expires_at from feature_build_drafts where id=${screen.target}`,
      );
    case 'routine run':
    case 'enrollment start':
      return expiry(() => tx`select expires_at from routine_actions where id=${screen.target}`);
    default:
      return undefined;
  }
}
