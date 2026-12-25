import type { I18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
import { isKeyAccess, isOrganizationRole } from '@retainer/shared';
import { startAuthentication } from '@simplewebauthn/browser';
import { useQuery } from '@tanstack/react-query';
import { Terminal } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { type Account, account as accountApi, type CliBrowserApproval } from '../api/account.js';
import { staleRead } from '../api/read-errors.js';
import { useUiFormat } from '../locales/format.js';
import { Button, Notice } from '../ui/index.js';
import { AccountFailureDetails, accountFailureMessage } from './account-errors.js';
import { ApprovalActions, ApprovalCard } from './approval-card.js';
import {
  AuthorizationReadError,
  ConsentError,
  useConsentSubmission,
} from './authorization-errors.js';
import { cliHistoryWords } from './cli-history.js';
import { roleLabel, useDisplay } from './format.js';
import { AccountFrame } from './screens.js';

function EndTime({ minutes }: { minutes: number }) {
  const format = useUiFormat();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 15000);
    return () => window.clearInterval(timer);
  }, []);
  const end = new Date(now + minutes * 60000);
  const day = { month: 'short', day: 'numeric' } as const;
  const time = { hour: 'numeric', minute: '2-digit' } as const;
  const timestamp = format.timestamp(end, day, time);
  return (
    <span className="font-normal text-muted-foreground">
      {' '}
      <Trans>
        · Until <bdi>{timestamp}</bdi> if approved now
      </Trans>
    </span>
  );
}

const accessMessages = {
  read: msg`read`,
  write: msg`write`,
  schema: msg`schema`,
};
const statuses = {
  pending: msg`This request is pending.`,
  approved: msg`This request is approved.`,
  denied: msg`This request is denied.`,
  used: msg`This request is used.`,
  ended: msg`This request is ended.`,
  expired: msg`This request is expired.`,
};

function describeAction(
  approval: CliBrowserApproval,
  i18n: I18n,
  display: (value: string) => string,
) {
  const { action } = approval;
  const targetName = display(approval.targetName);
  const raw = (key: string) => String(action.arguments[key] ?? '');
  const field = (key: string) => display(raw(key));
  const role = (key: string) => {
    const value = raw(key);
    return isOrganizationRole(value) ? roleLabel(i18n, value) : display(value);
  };
  const name = field('name');
  const id = field('id');
  const email = display(raw('email') || raw('userId'));
  switch (action.operation) {
    case 'archive job plan':
      return i18n._(
        msg`Archive job plan “${name}” (${id}) in ${targetName}. This cannot be undone. If paused, its unfinished jobs stop and held work is discarded.`,
      );
    case 'enable extension':
      return i18n._(
        msg`Enable extension “${name}” (${id}) in ${targetName} and restore its access.`,
      );
    case 'remove extension':
      return i18n._(
        msg`Remove extension “${name}” (${id}) from ${targetName}. This cannot be undone.`,
      );
    case 'delete workspace':
      return i18n._(
        msg`Delete the workspace ${targetName} and everything in it. It can be restored for 7 days.`,
      );
    case 'create API key': {
      const keyAccess = raw('access');
      const access = isKeyAccess(keyAccess)
        ? i18n._(accessMessages[keyAccess])
        : display(keyAccess);
      return action.arguments.worksForMe
        ? i18n._(
            msg`Create the API key “${name}” with ${access} access in ${targetName}. This key will also work with your personal memory.`,
          )
        : i18n._(msg`Create the API key “${name}” with ${access} access in ${targetName}.`);
    }
    case 'invite owner':
      return i18n._(msg`Invite ${email} to be an owner of ${targetName}.`);
    case 'change owner role': {
      const from = role('from');
      const to = role('role');
      return i18n._(msg`Change ${email} from ${from} to ${to} in ${targetName}.`);
    }
    case 'remove owner':
      return i18n._(msg`Remove ${email} as an owner of ${targetName}.`);
    default: {
      const operation = display(action.operation);
      return i18n._(msg`Requested operation: ${operation}`);
    }
  }
}

type DecisionFailure = { error: unknown; writeStarted: boolean };
const writeFailure = msg`Could not confirm that the decision was saved. Check the request status before making another decision.`;
const verificationFailure = msg`Device verification could not be completed. Try again or use another device.`;

function decisionMessage(i18n: I18n, failure: DecisionFailure) {
  if (!failure.writeStarted)
    return accountFailureMessage(i18n, {
      error: failure.error,
      message: verificationFailure,
    });
  const error = failure.error;
  if (error instanceof RetainerApiError) {
    switch (error.code) {
      case 'approval_closed':
        return i18n._(msg`This request was already decided or expired. Check the request status.`);
      case 'passkey_required':
        return i18n._(
          msg`This request requires a passkey. Check your passkeys in Your account, then check the request status.`,
        );
      case 'sign_in_required':
        return i18n._(msg`Sign in again to approve this request.`);
      case 'email_not_configured':
        return i18n._(
          msg`Outbound email is not configured. Ask an administrator to enable email before allowing unattended work.`,
        );
      case 'verified_email_required':
        return i18n._(msg`Verify your account email before approving unattended work.`);
    }
    if (error.status === 401) return i18n._(msg`Sign in to continue.`);
    if (error.status === 403)
      return i18n._(
        msg`This request could not be authorized. Check your account and the request status.`,
      );
  }
  return i18n._(writeFailure);
}

/** What a window lets the CLI decide, and how long it stays open (agent-trust spec 8). */
function WindowRequest({
  approval,
  reason,
  pending,
}: {
  approval: CliBrowserApproval;
  reason: string;
  pending: boolean;
}) {
  const { t, i18n } = useLingui();
  const format = useUiFormat();
  const display = useDisplay();
  const names = approval.workspaces?.map(({ name }) => name) ?? [approval.targetName];
  const target = new Intl.ListFormat(i18n.locale).format(names.map(display));
  const ends = format.timestamp(new Date(approval.expiresAt));
  return (
    <>
      <div className="space-y-1">
        <p className="font-medium wrap-anywhere">
          {approval.organizationId
            ? t`Manage members in ${target}`
            : approval.canActForYou
              ? t`Manage members, merge records and approve schema changes in ${target}`
              : t`Make your decisions in ${target}, including members and roles`}
        </p>
        <p className="text-muted-foreground">
          {approval.status === 'approved' ? (
            <Trans>
              Open until <bdi>{ends}</bdi>. Each decision keeps it open for another hour, up to 8
              hours in all.
            </Trans>
          ) : pending ? (
            <Trans>Ends after an hour without use, and after 8 hours at most.</Trans>
          ) : null}
        </p>
      </div>
      {reason ? (
        <div className="rounded-lg border border-border bg-muted/30 px-3 py-2.5">
          <p className="text-xs text-muted-foreground">
            <Trans>The agent says</Trans>
          </p>
          <p dir="auto" className="wrap-anywhere">
            {reason}
          </p>
        </div>
      ) : null}
      {pending ? (
        <p className="text-muted-foreground">
          {reason ? (
            <Trans>
              This reason doesn’t limit what you allow. Any agent using this login on this device
              can make these decisions while the window is open.
            </Trans>
          ) : (
            <Trans>
              Any agent using this login on this device can make these decisions while the window is
              open.
            </Trans>
          )}
        </p>
      ) : null}
    </>
  );
}

export function CliApprovalPage({ account, id }: { account: Account; id: string }) {
  const { t, i18n } = useLingui();

  const format = useUiFormat();
  const display = useDisplay();
  const request = useQuery({
    queryKey: ['cli-approval', id],
    queryFn: staleRead(() => accountApi.cliApproval(id)),
    retry: false,
  });
  const [answer, setAnswer] = useState<'approved' | 'denied' | null>(null);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const signOut = useConsentSubmission('cli');
  const [failure, setFailure] = useState<DecisionFailure | null>(null);
  const running = useRef(false);
  const statusRef = useRef<HTMLDivElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const denyRef = useRef<HTMLButtonElement>(null);
  const focusDecision = useRef(false);
  const focusStatus = useRef(false);
  const approval = request.data;
  const unattended = approval?.mode === 'unattended';
  const requestedReason = approval?.action.arguments.reason;
  const reason = typeof requestedReason === 'string' ? requestedReason : '';
  const status = approval?.status === 'pending' && answer ? answer : approval?.status;
  const pending = status === 'pending';
  const blocked = !!request.error || checking || !!failure?.writeStarted;
  useEffect(() => {
    if (focusStatus.current && status && status !== 'pending') {
      statusRef.current?.focus();
      focusStatus.current = false;
    }
  }, [status]);
  useEffect(() => {
    if (failure) errorRef.current?.focus();
  }, [failure]);
  useEffect(() => {
    if (focusDecision.current && !checking && !blocked && pending) {
      denyRef.current?.focus();
      focusDecision.current = false;
    }
  }, [checking, blocked, pending]);
  async function decide(allow: boolean) {
    if (!approval || running.current || blocked || !pending) return;
    running.current = true;
    setBusy(true);
    setFailure(null);
    let writeStarted = false;
    try {
      const assertion =
        allow && approval.passkey
          ? await startAuthentication({ optionsJSON: approval.passkey })
          : undefined;
      writeStarted = true;
      const result = await accountApi.decideCliApproval(id, allow, assertion);
      if (result.status !== 'approved' && result.status !== 'denied')
        throw new Error('Invalid decision response');
      focusStatus.current = true;
      setAnswer(result.status);
      if (result.status === 'approved' && approval.kind === 'elevation') void request.refetch();
    } catch (error) {
      setFailure({ error, writeStarted });
    } finally {
      setBusy(false);
      running.current = false;
    }
  }
  async function checkStatus() {
    if (running.current) return;
    running.current = true;
    setChecking(true);
    try {
      focusStatus.current = true;
      const result = await request.refetch();
      if (result.isSuccess) {
        focusDecision.current = result.data.status === 'pending';
        if (focusDecision.current) focusStatus.current = false;
        setFailure(null);
      }
    } finally {
      setChecking(false);
      running.current = false;
    }
  }
  const timestamp = (value: string) => format.timestamp(new Date(value));
  const title = unattended
    ? t`Unattended CLI access`
    : approval?.kind === 'elevation'
      ? t`Retainer CLI decisions`
      : t`Retainer CLI request`;
  const signInRequired =
    failure?.error instanceof RetainerApiError && failure.error.code === 'sign_in_required';
  return (
    <AccountFrame title={title} account={account} signOutTo={window.location.pathname}>
      <ApprovalCard>
        {request.error ? (
          <AuthorizationReadError
            kind="approval"
            error={request.error}
            retry={() => void checkStatus()}
            retrying={request.isFetching}
          />
        ) : null}
        {!approval && !request.error ? (
          <Notice>
            <Trans>Checking the request…</Trans>
          </Notice>
        ) : null}
        {approval ? (
          <>
            {!pending && status ? (
              <div tabIndex={-1} ref={statusRef}>
                <Notice>
                  {answer === status && answer === 'approved'
                    ? t`Allowed. Return to the terminal.`
                    : answer === status && answer === 'denied'
                      ? t`Denied. Return to the terminal.`
                      : i18n._(statuses[status])}
                </Notice>
              </div>
            ) : null}
            <div className="flex items-center gap-3">
              <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-accent/10 text-accent">
                <Terminal size={20} aria-hidden />
              </span>
              <div>
                <p className="font-medium">
                  <Trans>
                    Retainer CLI on <bdi dir="auto">{approval.machineName}</bdi>
                  </Trans>
                </p>
                <p className="text-xs text-muted-foreground">
                  <Trans>Connected {format.date(new Date(approval.connectedAt))}</Trans>
                </p>
              </div>
            </div>
            {approval.kind === 'elevation' && !unattended ? (
              <WindowRequest approval={approval} reason={reason} pending={pending} />
            ) : approval.kind === 'elevation' ? (
              <>
                <dl className="divide-y divide-border rounded-lg border border-border bg-muted/30">
                  <div className="grid grid-cols-[6rem_1fr] gap-2 px-3 py-2.5">
                    <dt className="text-muted-foreground">
                      <Trans>Workspace</Trans>
                    </dt>
                    <dd className="font-medium" dir="auto">
                      {approval.targetName}
                    </dd>
                  </div>
                  <div className="grid grid-cols-[6rem_1fr] gap-2 px-3 py-2.5">
                    <dt className="text-muted-foreground">
                      <Trans>Duration</Trans>
                    </dt>
                    <dd className="font-medium">
                      <Plural
                        value={Number(approval.action.arguments.minutes)}
                        one="# minute"
                        other="# minutes"
                      />
                      {pending ? (
                        <EndTime minutes={Number(approval.action.arguments.minutes)} />
                      ) : null}
                      {approval.status === 'approved' ? (
                        <span className="font-normal text-muted-foreground">
                          {' '}
                          <Trans>
                            · Ends <bdi>{timestamp(approval.expiresAt)}</bdi>
                          </Trans>
                        </span>
                      ) : null}
                    </dd>
                  </div>
                  {reason ? (
                    <div className="grid grid-cols-[6rem_1fr] gap-2 px-3 py-2.5">
                      <dt className="text-muted-foreground">
                        <Trans>Reason</Trans>
                      </dt>
                      <dd dir="auto">{reason}</dd>
                    </div>
                  ) : null}
                </dl>
                {pending || status === 'approved' ? (
                  <>
                    <Notice error>
                      <strong>
                        <Trans>
                          Act without asking in <bdi dir="auto">{approval.targetName}</bdi>
                        </Trans>
                      </strong>
                      <p className="mt-1">
                        <Trans>
                          Any agent using this login can act within your role, including resolving
                          duplicates, changing roles, approving or archiving plans and deleting the
                          workspace.
                        </Trans>
                      </p>
                      <p className="mt-1">
                        <Trans>
                          Urgent alerts arrive immediately, with a digest every 15 minutes.
                        </Trans>
                      </p>
                    </Notice>
                    <p>
                      <Trans>
                        End access in{' '}
                        <a href={`/app/account#cli-${approval.loginId}`} className="underline">
                          Your account
                        </a>{' '}
                        or run{' '}
                        <code dir="ltr" className="inline-block">
                          retainer elevate --end
                        </code>
                        .
                      </Trans>
                    </p>
                    <details className="text-muted-foreground">
                      <summary className={`cursor-pointer font-medium ${'pointer-coarse:py-3'}`}>
                        <Trans>What still needs approval?</Trans>
                      </summary>
                      <p className="mt-2">
                        <Trans>
                          New keys, app connections, new access windows, ownership and account
                          changes, provider consent and organization deletion still need separate
                          approval.
                        </Trans>
                      </p>
                    </details>
                  </>
                ) : null}
              </>
            ) : (
              <>
                <p>{describeAction(approval, i18n, display)}</p>
                {reason ? (
                  <p className="text-muted-foreground">
                    <Trans>
                      Reason from CLI: <bdi dir="auto">{reason}</bdi>
                    </Trans>
                  </p>
                ) : null}
              </>
            )}
            {approval.history ? (
              <section id="history" className="space-y-2 border-t border-border pt-4">
                <h2 className="font-semibold">
                  <Trans>History</Trans>
                </h2>
                {approval.history.length ? (
                  <ul className="divide-y divide-border">
                    {approval.history.map((item) => {
                      const words = cliHistoryWords(i18n, item);
                      return (
                        <li key={item.id} className="space-y-1 py-3">
                          <Trans>
                            <strong dir="auto">{words.kind}</strong> ·{' '}
                            <bdi>{timestamp(item.at)}</bdi>
                          </Trans>
                          {words.detail ? (
                            <p dir="auto" className="whitespace-pre-line wrap-anywhere">
                              {words.detail}
                            </p>
                          ) : null}
                          <p className="text-muted-foreground" dir="auto">
                            {words.undo}
                          </p>
                          {words.command ? (
                            <code dir="ltr" className="block wrap-anywhere text-xs">
                              {words.command}
                            </code>
                          ) : null}
                          {item.href ? (
                            <a className="underline" href={item.href}>
                              <Trans>Open in workspace</Trans>
                            </a>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p>
                    <Trans>No actions yet</Trans>
                  </p>
                )}
              </section>
            ) : null}
            {pending ? (
              <>
                {unattended && !approval.passkey ? (
                  <Notice error>
                    <Trans>
                      Add a passkey in{' '}
                      <a href="/app/account" className="underline">
                        Your account
                      </a>{' '}
                      to approve unattended work.
                    </Trans>
                  </Notice>
                ) : !approval.passkey ? (
                  <Notice warning>
                    <Trans>
                      Agents controlling this browser can approve requests. Add a passkey in{' '}
                      <a href="/app/account" className="underline">
                        Your account
                      </a>{' '}
                      to require device verification.
                    </Trans>
                  </Notice>
                ) : null}
                {failure ? (
                  <div ref={errorRef} tabIndex={-1}>
                    <Notice error>
                      <p>{decisionMessage(i18n, failure)}</p>
                      <AccountFailureDetails
                        failure={{ error: failure.error, message: writeFailure }}
                      />
                      {failure.writeStarted ? (
                        <Button
                          touch
                          size="small"
                          className="mt-2"
                          disabled={checking}
                          onClick={() => void checkStatus()}
                        >
                          {checking ? t`Checking the request…` : t`Check request status`}
                        </Button>
                      ) : null}
                    </Notice>
                  </div>
                ) : null}
                {signInRequired ? (
                  <Button
                    variant="outline"
                    touch={true}
                    disabled={busy || signOut.busy}
                    onClick={() => void signOut.signOut()}
                  >
                    {signOut.pending ? t`Signing out…` : t`Sign in again`}
                  </Button>
                ) : null}
                <ConsentError submit={signOut} />
                {busy ? (
                  <Notice>
                    <Trans>Processing the decision…</Trans>
                  </Notice>
                ) : null}
                <ApprovalActions>
                  <Button
                    ref={denyRef}
                    variant="outline"
                    disabled={busy || blocked}
                    onClick={() => void decide(false)}
                  >
                    <Trans>Deny</Trans>
                  </Button>
                  <Button
                    variant={
                      unattended || approval.action.operation === 'delete workspace'
                        ? 'destructive'
                        : 'primary'
                    }
                    disabled={busy || blocked || (unattended && !approval.passkey)}
                    onClick={() => void decide(true)}
                  >
                    {approval.passkey ? t`Allow with passkey` : t`Allow`}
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
