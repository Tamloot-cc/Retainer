import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { hostedClientId } from '@retainer/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import {
  type Account,
  account as accountApi,
  type Workspace,
  workspaceHref,
} from '../api/account.js';
import { api } from '../api/client.js';
import { useUiLanguage } from '../locales/context.js';
import {
  isInitialWorkspaceSetup,
  WorkspaceBindingChanges,
} from '../routes/schema/change-details.js';
import { describeOperation } from '../routes/schema/schema-model.js';
import { LocalizedQueryError } from '../routes/state.js';
import { Button, copyText, Input, Label, Muted, Notice, Stack } from '../ui/index.js';
import { commonMessages } from '../ui/messages.js';
import { type AccountState, managed } from './context.js';
import { type EntryFailure, entryFailure, entryMessages } from './entry-errors.js';
import { AccountFrame, InvitationDescription, InvitationRow, welcomeTitle } from './screens.js';
import { WorkspaceTemplateField } from './workspace-template.js';

function canCreateWorkspace(account: Account) {
  return account.organizations.length === 0 || managed(account).length > 0;
}

/** The same no-workspace step can return to the app or the current OAuth request. */
export function NeedWorkspace({
  account,
  oauthQuery,
  onWorkspace,
}: {
  account: Account;
  oauthQuery?: string;
  onWorkspace: (workspace: Workspace) => void;
}) {
  const { t, i18n } = useLingui();
  const { preview } = useUiLanguage();
  const canCreate = canCreateWorkspace(account);
  const invited = account.invitations.length > 0;
  const [skipInvitation, setSkipInvitation] = useState(false);
  const provision = useMutation({
    mutationFn: (template?: string) =>
      accountApi.ensureWorkspace({ skipInvitation, oauthQuery, template }),
    onSuccess: ({ workspace }) => {
      if (workspace) onWorkspace(workspace);
    },
  });
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const template = String(new FormData(event.currentTarget).get('template') ?? '');
    provision.mutate(template || undefined);
  }

  return (
    <Stack>
      {invited ? (
        <section className="flex flex-col gap-2">
          <h2 className="text-sm font-medium">
            <Trans>You've been invited</Trans>
          </h2>
          {account.invitations.map((invitation) => (
            <InvitationRow
              key={invitation.id}
              id={invitation.id}
              returnTo={window.location.pathname + window.location.search}
            >
              <InvitationDescription invitation={invitation} />
            </InvitationRow>
          ))}
          {canCreate && !skipInvitation ? (
            <div>
              <Button touch={preview} onClick={() => setSkipInvitation(true)}>
                <Trans>Create my own workspace</Trans>
              </Button>
            </div>
          ) : null}
        </section>
      ) : null}
      {!canCreate ? (
        <Notice>
          <Trans>Ask an owner or admin of your organization to add you to a workspace.</Trans>
        </Notice>
      ) : !invited || skipInvitation ? (
        <form onSubmit={create}>
          <Stack>
            <WorkspaceTemplateField />
            {provision.error ? (
              <Notice error>
                {entryFailure(i18n, preview, {
                  error: provision.error,
                  message: entryMessages.createWorkspace,
                })}
              </Notice>
            ) : null}
            {provision.data && !provision.data.workspace ? (
              <Notice>
                <Trans>An invitation is waiting for you. Reload this page to see it.</Trans>
              </Notice>
            ) : null}
            <div>
              <Button
                touch={preview}
                disabled={provision.isPending}
                type="submit"
                variant="primary"
              >
                {provision.isPending ? t`Creating workspace…` : t`Create workspace`}
              </Button>
            </div>
          </Stack>
        </form>
      ) : null}
    </Stack>
  );
}

export function HostedFirstRun({ account }: { account: Account }) {
  const { t, i18n } = useLingui();
  const { preview } = useUiLanguage();
  return (
    <AccountFrame
      title={welcomeTitle(account, i18n, preview)}
      description={t`Retainer gives your agents a place to remember your work.`}
      account={account}
    >
      <NeedWorkspace account={account} onWorkspace={openCreatedWorkspace} />
    </AccountFrame>
  );
}

function openCreatedWorkspace(workspace: Workspace) {
  window.location.replace(workspaceHref(workspace.slug));
}

function workspaceSetupPrompt(origin: string, workspace: AccountState['workspace']) {
  const alias = `retainer-${workspace.slug}`;
  return `Connect this agent to Retainer so we can set up my workspace.

Hosted MCP URL: ${origin}/mcp
Connection instructions: ${origin}/mcp/setup
Workspace: ${JSON.stringify(workspace.name)} (slug: ${workspace.slug}, ID: ${workspace.id})

First try an authenticated describe_schema on any existing Retainer connection. Reuse it only if it returns this workspace ID.

Otherwise follow the hosted instructions, using this workspace's public OAuth client and server name.

For Codex, add or update these tables in your Codex MCP configuration, then run codex mcp login ${alias}:

[mcp_servers.${alias}]
url = "${origin}/mcp"
[mcp_servers.${alias}.oauth]
client_id = "${hostedClientId(workspace.id, 'codex')}"
callback_url = "http://127.0.0.1/callback"

For Claude Code, run:
claude mcp add --transport http --scope user --client-id ${hostedClientId(workspace.id, 'claude')} ${alias} ${origin}/mcp
Then run claude mcp login ${alias}, or authenticate that server in /mcp.

Use the same server name for login. If it is already configured, reuse it and sign in again only if needed. Open the browser for me to approve access. This connection is registered for the workspace above.

Verify the workspace ID with describe_schema before reporting success or making any changes. If verification fails or the agent needs to reload, give me the exact next step and resume verification afterward.

Once verified, if initialized is false, read get_guide("discover_schema") and follow it. Explore the context and sources you can already access, ask only for what is missing, and show me the proposed schema and where contacts, conversations and notes will go. Explain the admin approval step when you show me the design. Once I agree in chat, submit it and direct me to the proposal here for admin approval. Call describe_schema again to verify setup is complete.`;
}

function StaffTemplateSetup({
  workspaceId,
  onApplied,
}: {
  workspaceId: string;
  onApplied: () => void;
}) {
  const { t, i18n } = useLingui();
  const { preview } = useUiLanguage();
  const templates = useQuery({
    queryKey: [workspaceId, 'templates'],
    queryFn: ({ signal }) => api.templates(signal),
  });
  const apply = useMutation({
    mutationFn: async (name: string) => {
      const result = await api.applyTemplate(name);
      if (result.status === 'failed')
        throw new Error(result.change?.error ?? 'The template could not be applied.');
      return result;
    },
    onSuccess: onApplied,
  });
  const error = templates.error ?? apply.error;
  return (
    <Stack>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const template = new FormData(event.currentTarget).get('template');
          if (typeof template === 'string' && template) apply.mutate(template);
        }}
      >
        <Stack>
          <Label>
            <Trans>Template</Trans>
            <select className="h-9 rounded-md border bg-background px-2" name="template" required>
              <option value="">
                <Trans>Choose a template</Trans>
              </option>
              {templates.data?.templates.map((template) => (
                <option key={template.name} value={template.name} dir="auto">
                  {template.label}
                </option>
              ))}
            </select>
          </Label>
          <div>
            <Button
              touch={preview}
              type="submit"
              variant="primary"
              disabled={!templates.data || apply.isPending}
            >
              <Trans>Propose template</Trans>
            </Button>
          </div>
        </Stack>
      </form>
      {preview && templates.error ? (
        <LocalizedQueryError
          error={templates.error}
          title={t`Could not load workspace templates`}
          retry={() => void templates.refetch()}
          retrying={templates.isFetching}
        />
      ) : error ? (
        <Notice error>
          {entryFailure(i18n, preview, {
            error,
            message: entryMessages.proposeTemplate,
          })}
        </Notice>
      ) : null}
    </Stack>
  );
}

export function WorkspaceSetup({
  state,
  onApplied,
}: {
  state: AccountState;
  onApplied: () => void;
}) {
  const { t, i18n } = useLingui();
  const { preview } = useUiLanguage();
  const { workspace, account } = state;
  const { name } = workspace;
  const [renaming, setRenaming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<MessageDescriptor | null>(null);
  const [error, setError] = useState<(EntryFailure & { diagnostic?: string }) | null>(null);
  const [showPrompt, setShowPrompt] = useState(false);
  const prompt = workspaceSetupPrompt(window.location.origin, workspace);
  const proposals = useQuery({
    queryKey: [workspace.id, 'setup-proposals'],
    queryFn: ({ signal }) => api.schemaChanges({ status: 'proposed', limit: 10, signal }),
    enabled: workspace.role === 'admin',
    refetchInterval: 5000,
    retry: false,
  });
  async function copy() {
    setStatus(null);
    if (await copyText(prompt)) {
      setStatus(msg`Copied. Paste the prompt into your agent.`);
    } else {
      setShowPrompt(true);
      setStatus(msg`Select and copy the prompt below.`);
    }
  }

  async function rename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const newName = String(data.get('name') ?? '');
    if (preview && !newName.trim()) {
      setError({ error: new Error(''), message: entryMessages.workspaceNameRequired });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await accountApi.renameWorkspace(workspace.id, newName);
      window.location.reload();
    } catch (e) {
      setError({
        error: e as Error,
        message: entryMessages.renameWorkspace,
      });
    } finally {
      setBusy(false);
    }
  }

  async function decide(id: string, decision: 'approve' | 'reject') {
    setBusy(true);
    setError(null);
    try {
      const result = await api.decideSchemaChange(id, decision);
      if (result.status === 'failed')
        setError({
          error: new Error(result.change?.error ?? 'The schema could not be applied.'),
          ...(result.change?.error ? { diagnostic: result.change.error } : {}),
          message: msg`The schema could not be applied. Review the proposal with your agent.`,
        });
      await proposals.refetch();
      onApplied();
    } catch (e) {
      setError({
        error: e as Error,
        message: entryMessages.decideSchema,
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <AccountFrame
      title={name}
      description={
        state.staff
          ? t`Apply a template or review a proposed schema.`
          : t`Set up your workspace with your agent.`
      }
      account={account}
      {...(state.staff ? {} : { currentWorkspace: workspace.id })}
    >
      {renaming ? (
        <form onSubmit={(event) => void rename(event)}>
          <Stack>
            <Label htmlFor="setup-workspace-name">
              <Trans>Workspace name</Trans>
              <Input
                id="setup-workspace-name"
                name="name"
                defaultValue={name}
                dir="auto"
                className={preview ? 'pointer-coarse:min-h-11' : undefined}
                maxLength={200}
                required
              />
            </Label>
            <div className="flex gap-2">
              <Button touch={preview} type="submit" variant="primary" disabled={busy}>
                <Trans>Save name</Trans>
              </Button>
              <Button touch={preview} disabled={busy} onClick={() => setRenaming(false)}>
                {i18n._(commonMessages.cancel)}
              </Button>
            </div>
          </Stack>
        </form>
      ) : workspace.role === 'admin' && !state.staff ? (
        <div>
          <Button touch={preview} size="small" onClick={() => setRenaming(true)}>
            <Trans>Rename workspace</Trans>
          </Button>
        </div>
      ) : null}
      {state.staff ? (
        <StaffTemplateSetup
          workspaceId={workspace.id}
          onApplied={() => {
            void proposals.refetch();
            onApplied();
          }}
        />
      ) : (
        <section className="rounded-lg border border-border bg-card p-5">
          <Stack>
            <h2 className="font-semibold">
              <Trans>Connect Codex or Claude Code</Trans>
            </h2>
            <p className="text-sm">
              <Trans>
                Copy the prompt and paste it into your agent. It will help you connect and design a
                workspace around the records you already use. After you agree on a design, a
                workspace admin reviews and approves the setup here.
              </Trans>
            </p>
            <div>
              <Button touch={preview} variant="primary" onClick={() => void copy()}>
                <Trans>Copy setup prompt</Trans>
              </Button>
            </div>
            <div className="contents" aria-live="polite">
              {status ? <Muted>{i18n._(status)}</Muted> : null}
            </div>
            {showPrompt ? (
              <textarea
                className="w-full rounded-md border p-2"
                aria-label={t`Setup prompt`}
                dir="ltr"
                readOnly
                value={prompt}
                rows={8}
              />
            ) : null}
          </Stack>
        </section>
      )}
      {preview && proposals.error ? (
        <LocalizedQueryError
          error={proposals.error}
          title={t`Could not load schema proposals`}
          retry={() => void proposals.refetch()}
          retrying={proposals.isFetching}
        />
      ) : null}
      {proposals.data?.changes.map((change) => (
        <section key={change.id} className="rounded-lg border border-border bg-card p-5">
          <Stack>
            <h2 className="font-semibold">
              {isInitialWorkspaceSetup(change)
                ? t`Initial workspace setup needs approval`
                : t`Schema change needs approval`}
            </h2>
            {change.reason ? (
              <Muted>
                <bdi dir="auto">{change.reason}</bdi>
              </Muted>
            ) : null}
            {change.workspaceBindingsDiff && (
              <WorkspaceBindingChanges diff={change.workspaceBindingsDiff} />
            )}
            <ul className="list-disc ps-5 text-sm">
              {change.request.map((op, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: immutable operation order
                <li key={index}>
                  {describeOperation(op, [])}
                  {op.op === 'create_object' && op.object.fields?.length ? (
                    <ul className="ms-4 list-disc text-muted-foreground">
                      {op.object.fields.map((field) => (
                        <li key={field.name}>
                          <Trans>
                            <bdi dir="auto">{field.label || field.name}</bdi> (
                            <bdi dir="ltr">{field.type.replaceAll('_', ' ')}</bdi>
                            {field.isNullable === false ? t`, required` : ''}
                            {field.isUnique ? t`, unique` : ''})
                          </Trans>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </li>
              ))}
            </ul>
            <div className="flex gap-2">
              <Button
                touch={preview}
                variant="primary"
                disabled={busy}
                onClick={() => void decide(change.id, 'approve')}
              >
                <Trans>Approve</Trans>
              </Button>
              <Button
                touch={preview}
                disabled={busy}
                onClick={() => void decide(change.id, 'reject')}
              >
                <Trans>Reject</Trans>
              </Button>
            </div>
          </Stack>
        </section>
      ))}
      {error ? (
        <Notice error>
          {entryFailure(i18n, preview, error)}
          {preview && error.diagnostic ? (
            <details className="mt-2">
              <summary className="cursor-pointer">
                <Trans>Details</Trans>
              </summary>
              <p dir="auto" className="mt-1 wrap-anywhere">
                {error.diagnostic}
              </p>
            </details>
          ) : null}
        </Notice>
      ) : null}
      <Muted>
        <Trans>Your records will appear here once your first schema is applied.</Trans>
      </Muted>
    </AccountFrame>
  );
}
