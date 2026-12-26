import { Trans, useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { account } from '../api/account.js';
import { type AgentWhatsAppStatus, api } from '../api/client.js';
import { useUiFormat } from '../locales/format.js';
import { QueryError } from '../routes/state.js';
import { ActionGroup, Button, Input, Label, Muted, Notice, Row, Stack } from '../ui/index.js';
import { commonMessages } from '../ui/messages.js';
import type { AccountState } from './context.js';
import { useDisplay } from './format.js';
import { SettingsWriteError, settingsFailureBlocked } from './settings-errors.js';
import { TrustSwitch } from './trust.js';

type Action = 'send' | 'verify' | 'switch' | 'disconnect';

export function AgentWhatsAppSettings({
  state,
  status,
  statusReadFailed,
}: {
  state: AccountState;
  statusReadFailed: boolean;
  status: Extract<AgentWhatsAppStatus, { available: true }>;
}) {
  const { t, i18n } = useLingui();

  const display = useDisplay();
  const client = useQueryClient();
  const workspace = state.workspace;
  const [editing, setEditing] = useState(false);
  const [sent, setSent] = useState(false);
  const [confirmSwitch, setConfirmSwitch] = useState(false);
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const codeField = useRef<HTMLInputElement>(null);
  const phoneField = useRef<HTMLInputElement>(null);
  const fieldId = useId();
  const refresh = () => client.invalidateQueries({ queryKey: ['agent-whatsapp', workspace.id] });
  const mutation = useMutation({
    mutationFn: (action: Action) => {
      if (action === 'send') return api.sendAgentWhatsAppCode(phone);
      if (action === 'verify') return api.verifyAgentWhatsAppCode(code);
      if (action === 'switch') return api.switchAgentWhatsApp(workspace.id);
      return api.disconnectAgentWhatsApp();
    },
    onError: (error, action) => {
      // A lost send response may still have delivered a code. Let the person enter it.
      if (
        action === 'send' &&
        (!(error instanceof RetainerApiError) ||
          (error.status >= 500 && error.code !== 'delivery_failed'))
      )
        setSent(true);
    },
    onSuccess: async (_, action) => {
      setCode('');
      if (action === 'send') {
        setSent(true);
        return;
      }
      setConfirmSwitch(false);
      setSent(false);
      setEditing(false);
      setPhone('');
      await refresh();
    },
  });
  const failure = mutation.error
    ? {
        error: mutation.error,
        action: mutation.variables === 'send' ? ('sendCode' as const) : ('whatsapp' as const),
      }
    : null;
  const inputBlocked = mutation.isPending || settingsFailureBlocked(failure);
  const blocked = inputBlocked || statusReadFailed;
  const errorCode = mutation.error instanceof RetainerApiError ? mutation.error.code : undefined;
  const invalidPhone = errorCode === 'invalid_phone';
  const invalidCode = errorCode === 'invalid_code';
  useEffect(() => {
    if (sent) codeField.current?.focus();
  }, [sent]);
  useEffect(() => {
    if (invalidPhone) phoneField.current?.focus();
    if (invalidCode) codeField.current?.focus();
  }, [invalidPhone, invalidCode]);
  const submit = (event: FormEvent, action: Action) => {
    event.preventDefault();
    if (!blocked) mutation.mutate(action);
  };
  const helpId = `${fieldId}-help`;
  const errorId = `${fieldId}-error`;
  return (
    <Stack>
      <div className="space-y-3 text-sm">
        {status.replaced ? (
          <Notice>
            <Trans>Your WhatsApp number was connected to another Retainer account.</Trans>
          </Notice>
        ) : null}
        {status.blocked ? (
          <Notice>
            <Trans>A workspace admin disabled your WhatsApp connection here.</Trans>
          </Notice>
        ) : status.connected ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p role="status" className="min-w-0 wrap-anywhere">
              <span className="font-medium">
                <Trans>
                  Connected to <bdi dir="auto">{workspace.name}</bdi>
                </Trans>
              </span>
              {status.masked ? (
                <Muted>
                  · <bdi dir="ltr">{status.masked}</bdi>
                </Muted>
              ) : null}
            </p>
            <Row>
              {status.chatUrl ? (
                <Button touch={true} asChild variant="primary">
                  <a href={status.chatUrl}>
                    <Trans>Open WhatsApp chat</Trans>
                  </a>
                </Button>
              ) : null}
              <Button touch={true} onClick={() => mutation.mutate('disconnect')} disabled={blocked}>
                <Trans>Disconnect</Trans>
              </Button>
            </Row>
          </div>
        ) : status.connectedElsewhere ? (
          confirmSwitch ? (
            <div className="space-y-3">
              <p className="max-w-prose">
                <Trans>
                  Switch WhatsApp to{' '}
                  <bdi dir="auto" className="wrap-anywhere">
                    {workspace.name}
                  </bdi>
                  ? Earlier messages remain visible in WhatsApp.
                </Trans>
              </p>
              <ActionGroup>
                <Button
                  touch={true}
                  variant="primary"
                  disabled={blocked}
                  onClick={() => mutation.mutate('switch')}
                >
                  <Trans>Switch workspace</Trans>
                </Button>
                <Button touch={true} disabled={blocked} onClick={() => setConfirmSwitch(false)}>
                  {i18n._(commonMessages.cancel)}
                </Button>
              </ActionGroup>
            </div>
          ) : (
            <StatusRow text={t`Your number is connected to another workspace.`}>
              <Button touch={true} disabled={blocked} onClick={() => setConfirmSwitch(true)}>
                <Trans>Switch workspace</Trans>
              </Button>
            </StatusRow>
          )
        ) : editing ? (
          <form
            className="max-w-xs space-y-3"
            method="post"
            aria-label={sent ? t`Verify your WhatsApp number` : t`Connect your WhatsApp number`}
            onSubmit={(event) => submit(event, sent ? 'verify' : 'send')}
          >
            <p className="text-sm text-muted-foreground">
              {t`It will work in ${display(workspace.name)}, with your permissions.`}
            </p>
            <div className="space-y-1.5">
              <Label htmlFor={fieldId}>{sent ? t`Verification code` : t`WhatsApp number`}</Label>
              <p id={helpId} className="text-sm text-muted-foreground">
                {sent
                  ? t`Enter the six-digit code we sent you on WhatsApp.`
                  : t`Include the country code.`}
              </p>
              {sent ? (
                <input
                  key="code"
                  ref={codeField}
                  id={fieldId}
                  name="code"
                  dir="ltr"
                  disabled={inputBlocked}
                  type="text"
                  inputMode="numeric"
                  enterKeyHint="done"
                  className="h-8 w-full rounded-md border border-input bg-background px-2.5 font-mono text-sm tracking-widest outline-hidden focus:ring-2 focus:ring-ring pointer-coarse:min-h-11"
                  autoComplete="one-time-code"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  aria-describedby={invalidCode ? `${helpId} ${errorId}` : helpId}
                  aria-invalid={invalidCode || undefined}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                  value={code}
                  onChange={(event) => {
                    setCode(event.target.value);
                    mutation.reset();
                  }}
                />
              ) : (
                <Input
                  touch={true}
                  key="phone"
                  ref={phoneField}
                  id={fieldId}
                  name="phone"
                  dir="ltr"
                  disabled={inputBlocked}
                  type="tel"
                  enterKeyHint="send"
                  autoComplete="tel"
                  aria-describedby={invalidPhone ? `${helpId} ${errorId}` : helpId}
                  aria-invalid={invalidPhone || undefined}
                  required
                  value={phone}
                  onChange={(event) => {
                    setPhone(event.target.value);
                    mutation.reset();
                  }}
                />
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button touch={true} variant="primary" type="submit" disabled={blocked}>
                {sent ? t`Verify and connect` : t`Send code via WhatsApp`}
              </Button>
              {sent ? (
                <>
                  <Button touch={true} disabled={blocked} onClick={() => mutation.mutate('send')}>
                    <Trans>Resend code</Trans>
                  </Button>
                  <Button
                    touch={true}
                    variant="ghost"
                    disabled={blocked}
                    onClick={() => {
                      setSent(false);
                      setCode('');
                      mutation.reset();
                    }}
                  >
                    <Trans>Change number</Trans>
                  </Button>
                </>
              ) : null}
            </div>
          </form>
        ) : (
          <StatusRow text={t`Your number isn’t connected.`}>
            <Button
              touch={true}
              variant="primary"
              disabled={blocked}
              onClick={() => setEditing(true)}
            >
              <Trans>Connect WhatsApp</Trans>
            </Button>
          </StatusRow>
        )}
        {status.connected && workspace.role !== 'viewer' ? (
          <TrustSwitch
            trusted={status.trusted}
            target={{ kind: 'whatsapp', workspaceId: workspace.id }}
            description={t`The agent on WhatsApp can make decisions I ask for, like turning on automations or accepting changes. So can anyone who uses my WhatsApp.`}
            disabled={blocked}
            save={(on, proof) => account.trustWhatsApp(workspace.id, on, proof)}
            onSaved={refresh}
          />
        ) : null}
        {failure ? (
          <div id={errorId}>
            <SettingsWriteError failure={failure} />
          </div>
        ) : null}
      </div>
      {workspace.role === 'admin' ? (
        <WhatsAppMembers
          workspaceId={workspace.id}
          refresh={refresh}
          statusReadFailed={statusReadFailed}
        />
      ) : null}
    </Stack>
  );
}

/** Where the person's own number stands, with the one thing to do about it at the end of the line. */
function StatusRow({ text, children }: { text: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="min-w-0 text-muted-foreground">{text}</p>
      {children}
    </div>
  );
}

function WhatsAppMembers({
  workspaceId,
  refresh,
  statusReadFailed,
}: {
  workspaceId: string;
  statusReadFailed: boolean;
  refresh: () => Promise<unknown>;
}) {
  const { t } = useLingui();

  const display = useDisplay();
  const format = useUiFormat();
  const client = useQueryClient();
  const key = ['agent-whatsapp-members', workspaceId];
  const channels = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api.agentWhatsAppMembers(signal),
  });
  const members = useQuery({
    queryKey: ['account', 'members', workspaceId],
    queryFn: () => account.members(workspaceId),
  });
  const change = useMutation({
    mutationFn: ({ userId, blocked }: { userId: string; blocked: boolean }) =>
      api.blockAgentWhatsApp(userId, blocked),
    onSuccess: async () => {
      await Promise.all([refresh(), client.invalidateQueries({ queryKey: key })]);
    },
  });
  const failure = change.error ? { error: change.error, action: 'whatsapp' as const } : null;
  const unavailable =
    statusReadFailed ||
    change.isPending ||
    settingsFailureBlocked(failure) ||
    channels.isError ||
    members.isError;
  const readError = channels.error ?? members.error;
  const links = new Map(channels.data?.links.map((link) => [link.userId, link]));
  const blocked = new Set(channels.data?.blocked);
  const rows =
    members.data?.members.filter(
      (member) => links.has(member.userId) || blocked.has(member.userId),
    ) ?? [];
  // Nobody to manage yet: the person's own row above says all there is.
  if (channels.data && members.data && !readError && !rows.length) return null;
  return (
    <section className="space-y-2 pt-4">
      <h3 className="text-sm font-medium">
        <Trans>Members using WhatsApp</Trans>
      </h3>
      {readError ? (
        <QueryError
          error={readError}
          title={t`Couldn’t load member connections`}
          retry={() => {
            void channels.refetch();
            void members.refetch();
          }}
          retrying={channels.isFetching || members.isFetching}
        />
      ) : null}
      {(!channels.data && !channels.error) || (!members.data && !members.error) ? (
        <Muted>
          <Trans>Loading member connections…</Trans>
        </Muted>
      ) : null}
      {rows.length ? (
        <ul className="divide-y divide-border">
          {rows.map((member) => {
            const link = links.get(member.userId);
            const disabled = blocked.has(member.userId);
            return (
              <li
                key={member.userId}
                className="flex flex-wrap items-center justify-between gap-2 py-2"
              >
                <div>
                  <p className="text-sm font-medium">
                    <bdi dir="auto">{member.name}</bdi>
                  </p>
                  <Muted>
                    {link
                      ? t`${display(link.masked)} · Last used ${format.date(new Date(link.lastUsedAt))}`
                      : t`Disabled`}
                  </Muted>
                </div>
                <Button
                  touch={true}
                  size="small"
                  disabled={unavailable}
                  aria-label={
                    disabled
                      ? t`Enable WhatsApp for ${display(member.name)}`
                      : t`Disable WhatsApp for ${display(member.name)}`
                  }
                  onClick={() => change.mutate({ userId: member.userId, blocked: !disabled })}
                >
                  {disabled ? t`Enable` : t`Disable`}
                </Button>
              </li>
            );
          })}
        </ul>
      ) : null}
      <SettingsWriteError failure={failure} />
    </section>
  );
}
