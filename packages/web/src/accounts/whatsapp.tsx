import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { account } from '../api/account.js';
import { type AgentWhatsAppStatus, api } from '../api/client.js';
import { ActionGroup, Button, Input, Label, Muted, Notice, Row, Stack } from '../ui/index.js';
import type { AccountState } from './context.js';

type Action = 'send' | 'verify' | 'switch' | 'disconnect';

export function AgentWhatsAppSettings({
  state,
  status,
}: {
  state: AccountState;
  status: Extract<AgentWhatsAppStatus, { available: true }>;
}) {
  const client = useQueryClient();
  const workspace = state.workspace;
  const [editing, setEditing] = useState(false);
  const [sent, setSent] = useState(false);
  const [confirmSwitch, setConfirmSwitch] = useState(false);
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const codeField = useRef<HTMLInputElement>(null);
  const fieldId = useId();
  const refresh = () => client.invalidateQueries({ queryKey: ['agent-whatsapp', workspace.id] });
  const mutation = useMutation({
    mutationFn: (action: Action) => {
      if (action === 'send') return api.sendAgentWhatsAppCode(phone);
      if (action === 'verify') return api.verifyAgentWhatsAppCode(code);
      if (action === 'switch') return api.switchAgentWhatsApp(workspace.id);
      return api.disconnectAgentWhatsApp();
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
  useEffect(() => {
    if (sent) codeField.current?.focus();
  }, [sent]);
  const submit = (event: FormEvent, action: Action) => {
    event.preventDefault();
    mutation.mutate(action);
  };
  const helpId = `${fieldId}-help`;
  return (
    <Stack>
      <div className="space-y-3 text-sm">
        {status.replaced ? (
          <Notice>Your WhatsApp number was connected to another Retainer account.</Notice>
        ) : null}
        {status.blocked ? (
          <Notice>A workspace admin disabled your WhatsApp connection here.</Notice>
        ) : status.connected ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p role="status" className="min-w-0 wrap-anywhere">
              <span className="font-medium">Connected to {workspace.name}</span>
              {status.masked ? <Muted> · {status.masked}</Muted> : null}
            </p>
            <Row>
              {status.chatUrl ? (
                <Button asChild variant="primary">
                  <a href={status.chatUrl}>Open WhatsApp chat</a>
                </Button>
              ) : null}
              <Button onClick={() => mutation.mutate('disconnect')} disabled={mutation.isPending}>
                Disconnect
              </Button>
            </Row>
          </div>
        ) : status.connectedElsewhere ? (
          <>
            <Muted>Your number is connected to another workspace.</Muted>
            {confirmSwitch ? (
              <Stack>
                <p>
                  Switch WhatsApp to <bdi className="wrap-anywhere">{workspace.name}</bdi>? Earlier
                  messages remain visible in WhatsApp.
                </p>
                <ActionGroup>
                  <Button
                    variant="primary"
                    disabled={mutation.isPending}
                    onClick={() => mutation.mutate('switch')}
                  >
                    Switch workspace
                  </Button>
                  <Button disabled={mutation.isPending} onClick={() => setConfirmSwitch(false)}>
                    Cancel
                  </Button>
                </ActionGroup>
              </Stack>
            ) : (
              <Button onClick={() => setConfirmSwitch(true)}>Switch workspace</Button>
            )}
          </>
        ) : editing ? (
          <form
            className="max-w-xs space-y-3"
            method="post"
            aria-label={sent ? 'Verify your WhatsApp number' : 'Connect your WhatsApp number'}
            onSubmit={(event) => submit(event, sent ? 'verify' : 'send')}
          >
            <div className="space-y-1.5">
              <Label htmlFor={fieldId}>{sent ? 'Verification code' : 'WhatsApp number'}</Label>
              <p id={helpId} className="text-sm text-muted-foreground">
                {sent
                  ? 'Open WhatsApp on your primary phone for the six-digit code.'
                  : `Include the country code. WhatsApp uses your agent permissions in ${workspace.name}.`}
              </p>
              {sent ? (
                <input
                  key="code"
                  ref={codeField}
                  id={fieldId}
                  name="code"
                  type="text"
                  inputMode="numeric"
                  enterKeyHint="done"
                  className="h-8 w-full rounded-md border border-input bg-background px-2.5 font-mono text-sm tracking-widest outline-hidden focus:ring-2 focus:ring-ring pointer-coarse:min-h-11"
                  autoComplete="one-time-code"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  aria-describedby={helpId}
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
                  key="phone"
                  id={fieldId}
                  name="phone"
                  type="tel"
                  enterKeyHint="send"
                  autoComplete="tel"
                  aria-describedby={helpId}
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
              <Button variant="primary" type="submit" disabled={mutation.isPending}>
                {sent ? 'Verify and connect' : 'Send code via WhatsApp'}
              </Button>
              {sent ? (
                <>
                  <Button disabled={mutation.isPending} onClick={() => mutation.mutate('send')}>
                    Resend code
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={mutation.isPending}
                    onClick={() => {
                      setSent(false);
                      setCode('');
                      mutation.reset();
                    }}
                  >
                    Change number
                  </Button>
                </>
              ) : null}
            </div>
          </form>
        ) : (
          <Button variant="primary" onClick={() => setEditing(true)}>
            Connect WhatsApp
          </Button>
        )}
        {mutation.error ? <Notice error>{mutation.error.message}</Notice> : null}
      </div>
      {workspace.role === 'admin' ? (
        <WhatsAppMembers workspaceId={workspace.id} refresh={refresh} />
      ) : null}
    </Stack>
  );
}

function WhatsAppMembers({
  workspaceId,
  refresh,
}: {
  workspaceId: string;
  refresh: () => Promise<unknown>;
}) {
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
  const links = new Map(channels.data?.links.map((link) => [link.userId, link]));
  const blocked = new Set(channels.data?.blocked);
  const rows =
    members.data?.members.filter(
      (member) => links.has(member.userId) || blocked.has(member.userId),
    ) ?? [];
  return (
    <section className="space-y-2 border-t border-border pt-3">
      <h3 className="text-sm font-medium">Member connections</h3>
      {channels.error || members.error ? (
        <Notice error>{(channels.error ?? members.error)?.message}</Notice>
      ) : null}
      {channels.data && members.data && !rows.length ? <Muted>No member connections.</Muted> : null}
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
                  <p className="text-sm font-medium">{member.name}</p>
                  <Muted>
                    {link
                      ? `${link.masked} · Last used ${new Date(link.lastUsedAt).toLocaleDateString()}`
                      : 'Disabled'}
                  </Muted>
                </div>
                <Button
                  size="small"
                  disabled={change.isPending}
                  aria-label={`${disabled ? 'Enable' : 'Disable'} WhatsApp for ${member.name}`}
                  onClick={() => change.mutate({ userId: member.userId, blocked: !disabled })}
                >
                  {disabled ? 'Enable' : 'Disable'}
                </Button>
              </li>
            );
          })}
        </ul>
      ) : null}
      {change.error ? <Notice error>{change.error.message}</Notice> : null}
    </section>
  );
}
