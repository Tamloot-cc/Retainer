import { RetainerApiError } from '@retainer/sdk';
import { startAuthentication } from '@simplewebauthn/browser';
import { useQuery } from '@tanstack/react-query';
import { Terminal } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  type Account,
  account as accountApi,
  type CliBrowserApproval,
  signOutOfAccount,
} from '../api/account.js';
import { Button, Notice } from '../ui/index.js';
import { ApprovalActions, ApprovalCard } from './approval-card.js';
import { AccountFrame } from './screens.js';

function EndTime({ minutes }: { minutes: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <span className="font-normal text-muted-foreground">
      {' '}
      · Until{' '}
      {new Date(now + minutes * 60000).toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      })}{' '}
      if approved now
    </span>
  );
}

function describeAction(approval: CliBrowserApproval) {
  const { action, targetName } = approval;
  const field = (key: string) => String(action.arguments[key] ?? '');
  switch (action.operation) {
    case 'archive job plan':
      return `Archive job plan “${field('name')}” (${field('id')}) in ${targetName}. This cannot be undone. If paused, its unfinished jobs stop and held work is discarded.`;
    case 'archive routine':
      return `Archive routine “${field('name')}” (${field('id')}) in ${targetName}. Its runs stop. This cannot be undone.`;
    case 'enable extension':
      return `Enable extension “${field('name')}” (${field('id')}) in ${targetName} and restore its access.`;
    case 'delete workspace':
      return `Delete the workspace ${targetName} and everything in it. It can be restored for 7 days.`;
    case 'create API key':
      return `Create the API key “${field('name')}” with ${field('access')} access in ${targetName}.${
        action.arguments.worksForMe ? ' This key will also work with your personal memory.' : ''
      }`;
    case 'invite owner':
      return `Invite ${field('email')} to be an owner of ${targetName}.`;
    case 'change owner role':
      return `Change ${field('email') || field('userId')} from ${field('from')} to ${field('role')} in ${targetName}.`;
    case 'remove owner':
      return `Remove ${field('email') || field('userId')} as an owner of ${targetName}.`;
    default:
      return action.operation;
  }
}

export function CliApprovalPage({ account, id }: { account: Account; id: string }) {
  const request = useQuery({
    queryKey: ['cli-approval', id],
    queryFn: () => accountApi.cliApproval(id),
    retry: false,
  });
  const [answer, setAnswer] = useState<'approved' | 'denied' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const approval = request.data;
  const unattended = approval?.mode === 'unattended';
  const requestedReason = approval?.action.arguments.reason;
  const reason = typeof requestedReason === 'string' ? requestedReason : '';
  // An answer given here stands until the refetch returns the saved status.
  const status = approval?.status === 'pending' && answer ? answer : approval?.status;
  const pending = status === 'pending';
  async function decide(allow: boolean) {
    if (!approval) return;
    setBusy(true);
    setError(null);
    try {
      const assertion =
        allow && approval.passkey
          ? await startAuthentication({ optionsJSON: approval.passkey })
          : undefined;
      const result = await accountApi.decideCliApproval(id, allow, assertion);
      setAnswer(result.status);
      if (result.status === 'approved' && approval.kind === 'elevation') void request.refetch();
    } catch (error) {
      setError(error instanceof Error ? error : new Error('The approval could not be saved.'));
    } finally {
      setBusy(false);
    }
  }
  const title = unattended
    ? 'Unattended CLI access'
    : approval?.kind === 'elevation'
      ? 'Retainer CLI decisions'
      : 'Retainer CLI request';
  return (
    <AccountFrame title={title} account={account} signOutTo={window.location.pathname}>
      <ApprovalCard>
        {request.error && !answer ? <Notice error>{request.error.message}</Notice> : null}
        {!approval && !request.error ? <Notice>Checking the request…</Notice> : null}
        {approval ? (
          <>
            {!pending ? (
              <Notice>
                {answer === 'approved'
                  ? 'Allowed. Return to the terminal.'
                  : answer === 'denied'
                    ? 'Denied. Return to the terminal.'
                    : `This request is ${approval.status}.`}
              </Notice>
            ) : null}
            <div className="flex items-center gap-3">
              <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-accent/10 text-accent">
                <Terminal size={20} aria-hidden />
              </span>
              <div>
                <p className="font-medium">
                  Retainer CLI on <bdi>{approval.machineName}</bdi>
                </p>
                <p className="text-xs text-muted-foreground">
                  Connected {new Date(approval.connectedAt).toLocaleDateString()}
                </p>
              </div>
            </div>
            {approval.kind === 'elevation' ? (
              <>
                <dl className="divide-y divide-border rounded-lg border border-border bg-muted/30">
                  <div className="grid grid-cols-[6rem_1fr] gap-2 px-3 py-2.5">
                    <dt className="text-muted-foreground">
                      {approval.organizationId && !approval.workspaceId
                        ? 'Organization'
                        : 'Workspace'}
                    </dt>
                    <dd className="font-medium" dir="auto">
                      {approval.targetName}
                    </dd>
                  </div>
                  <div className="grid grid-cols-[6rem_1fr] gap-2 px-3 py-2.5">
                    <dt className="text-muted-foreground">Duration</dt>
                    <dd className="font-medium">
                      {String(approval.action.arguments.minutes)} minutes
                      {pending && unattended ? (
                        <EndTime minutes={Number(approval.action.arguments.minutes)} />
                      ) : null}
                      {approval.status === 'approved' ? (
                        <span className="font-normal text-muted-foreground">
                          {' '}
                          · Ends {new Date(approval.expiresAt).toLocaleString()}
                        </span>
                      ) : null}
                    </dd>
                  </div>
                  {reason ? (
                    <div className="grid grid-cols-[6rem_1fr] gap-2 px-3 py-2.5">
                      <dt className="text-muted-foreground">Reason</dt>
                      <dd dir="auto">{reason}</dd>
                    </div>
                  ) : null}
                </dl>
                {unattended && (pending || status === 'approved') ? (
                  <>
                    <Notice error>
                      <strong>Act without asking in {approval.targetName}</strong>
                      <p className="mt-1">
                        Any agent using this login can act within your role, including resolving
                        duplicates, changing roles, approving or archiving plans and deleting the
                        workspace.
                      </p>
                      <p className="mt-1">
                        Urgent alerts arrive immediately, with a digest every 15 minutes.
                      </p>
                    </Notice>
                    <p>
                      End access in{' '}
                      <a href={`/app/account#cli-${approval.loginId}`} className="underline">
                        Your account
                      </a>{' '}
                      or run <code className="inline-block">retainer elevate --end</code>.
                    </p>
                    <details className="text-muted-foreground">
                      <summary className="cursor-pointer font-medium">
                        What still needs approval?
                      </summary>
                      <p className="mt-2">
                        New keys, app connections, new access windows, ownership and account
                        changes, provider consent and organization deletion still need separate
                        approval.
                      </p>
                    </details>
                  </>
                ) : pending ? (
                  <p>
                    Any agent using this login on this device can make decisions on your behalf
                    during this time.
                  </p>
                ) : null}
              </>
            ) : (
              <>
                <p>{describeAction(approval)}</p>
                {reason ? (
                  <p className="text-muted-foreground">
                    Reason from CLI: <bdi>{reason}</bdi>
                  </p>
                ) : null}
              </>
            )}
            {approval.history ? (
              <section id="history" className="space-y-2 border-t border-border pt-4">
                <h2 className="font-semibold">History</h2>
                {approval.history.length ? (
                  <ul className="divide-y divide-border">
                    {approval.history.map((item) => (
                      <li key={item.id} className="space-y-1 py-3">
                        <strong>{item.kind}</strong> · {new Date(item.at).toLocaleString()}
                        <p>{item.detail}</p>
                        <p className="text-muted-foreground">{item.undo}</p>
                        {item.href ? (
                          <a className="underline" href={item.href}>
                            Open in workspace
                          </a>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p>No actions recorded.</p>
                )}
              </section>
            ) : null}
            {pending ? (
              <>
                {unattended && !approval.passkey ? (
                  <Notice error>
                    Add a passkey in{' '}
                    <a href="/app/account" className="underline">
                      Your account
                    </a>{' '}
                    to approve unattended work.
                  </Notice>
                ) : !approval.passkey ? (
                  <Notice>
                    Agents controlling this browser can approve requests. Add a passkey in{' '}
                    <a href="/app/account" className="underline">
                      Your account
                    </a>{' '}
                    to require device verification.
                  </Notice>
                ) : null}
                {error ? <Notice error>{error.message}</Notice> : null}
                {error instanceof RetainerApiError && error.code === 'sign_in_required' ? (
                  <Button
                    variant="outline"
                    onClick={() => void signOutOfAccount(window.location.pathname)}
                  >
                    Sign in again
                  </Button>
                ) : null}
                <ApprovalActions>
                  <Button variant="outline" disabled={busy} onClick={() => void decide(false)}>
                    Deny
                  </Button>
                  <Button
                    variant={
                      unattended || approval.action.operation === 'delete workspace'
                        ? 'destructive'
                        : 'primary'
                    }
                    disabled={busy || (unattended && !approval.passkey)}
                    onClick={() => void decide(true)}
                  >
                    {approval.passkey ? 'Allow with passkey' : 'Allow'}
                  </Button>
                </ApprovalActions>
              </>
            ) : null}
          </>
        ) : null}
      </ApprovalCard>
    </AccountFrame>
  );
}
