import { Plural, Trans, useLingui } from '@lingui/react/macro';
import {
  isOrganizationManager,
  type KeyAccess,
  ORGANIZATION_ROLES,
  type OrganizationRole,
  pinnedMcpAddress,
  WORKSPACE_ROLES,
  type WorkspaceRole,
} from '@retainer/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, type ReactNode, useState } from 'react';
import {
  account as accountApi,
  type PendingInvitation,
  type WorkspaceKey,
  workspaceHref,
} from '../api/account.js';
import { canMutate, useWorkspace } from '../api/client.js';
import { readWithStaleData } from '../api/read-errors.js';
import { useUiLanguage } from '../locales/context.js';
import { isolate } from '../locales/format.js';
import { useSimple } from '../routes/developer.js';
import { RecordingSettingsPanel } from '../routes/recordings/settings.js';
import { failedToLoad, LocalizedQueryError, useView } from '../routes/state.js';
import {
  ActionGroup,
  Button,
  Checkbox,
  Code,
  CopyButton,
  Disclosure,
  Input,
  Label,
  Muted,
  Notice,
  Segmented,
  SelectMenu,
  Stack,
  Table,
  Td,
  Tr,
} from '../ui/index.js';
import { SAVE_SHORTCUT, submitOnShortcut } from '../ui/keyboard.js';
import { commonMessages } from '../ui/messages.js';
import { SettingsSection } from '../ui/settings-section.js';
import { usePageShortcuts } from '../ui/shortcut-page.js';
import { ConnectedApps } from './connections.js';
import { type AccountState, useAccount } from './context.js';
import {
  keyAccessOptions,
  keyAccessWords,
  organizationRoleHint,
  organizationRoleOptions,
  providerNames,
  roleLabel,
  useShortDate,
  workspaceRoleHint,
  workspaceRoleOptions,
} from './format.js';
import { MemoryTab } from './memory.js';
import { SettingsDialog } from './settings-dialog.js';
import { type SettingsFailure, SettingsWriteError, useSettingsWrite } from './settings-errors.js';
import { SettingsFrame, useSettingsNavigation } from './settings-navigation.js';
import { SimpleSidebarSetting } from './simple-sidebar.js';
import { TimeZoneSetting } from './time-zone.js';
import { AgentWhatsAppSettings } from './whatsapp.js';
import { WorkspaceTemplateField } from './workspace-template.js';

/** `/app/w/<slug>/settings`: people, agents and the workspace (accounts spec 5.1). */

const legacyTabs = new Map([
  ['members', 'workspace'],
  ['agents', 'connections'],
  ['whatsapp', 'connections'],
]);

export function SettingsPage() {
  const { t } = useLingui();
  const { state, admin, whatsappStatus, whatsapp, tabs, allowedTabs } = useSettingsNavigation();
  const simple = useSimple();
  const { preview } = useUiLanguage();
  const { session } = useWorkspace();
  const { search } = useView();
  // Key and staff settings share one page. Retain panels that were already
  // open when switching levels, including unsaved recording instructions.
  const [openedAdvanced, setOpenedAdvanced] = useState(!simple);
  if (!simple && !openedAdvanced) setOpenedAdvanced(true);
  if (!state)
    return (
      <SettingsFrame tabs={tabs} current="workspace">
        <Stack>
          <Notice>
            <Trans>
              Your operator manages workspace members and API keys from the command line.
            </Trans>
          </Notice>
          {canMutate(session, 'admin') ? <SimpleSidebarSetting /> : null}
          {session.scopes.includes('admin') && (openedAdvanced || search.tab === 'recording') ? (
            <RecordingSettingsPanel canEdit />
          ) : null}
        </Stack>
      </SettingsFrame>
    );
  if (state.staff)
    return (
      <SettingsFrame tabs={tabs} current="workspace">
        <Stack>
          {(openedAdvanced || search.tab === 'memory') && <MemoryTab />}
          {(openedAdvanced || search.tab === 'recording') && <RecordingSettingsPanel canEdit />}
          {session.jobsAvailable ? (
            <SettingsSection title={t`Time zone`}>
              <TimeZoneSetting />
            </SettingsSection>
          ) : null}
        </Stack>
      </SettingsFrame>
    );
  const requestedTab = search.tab && (legacyTabs.get(search.tab) ?? search.tab);
  const tab =
    requestedTab !== 'schema' && requestedTab !== 'extensions'
      ? (allowedTabs.find((t) => t.value === requestedTab)?.value ?? 'workspace')
      : 'workspace';
  return (
    <SettingsFrame tabs={tabs} current={tab}>
      {tab === 'workspace' ? (
        <Stack>
          <WorkspaceMembers state={state} />
          {admin ? <WorkspacePreferences state={state} /> : null}
        </Stack>
      ) : tab === 'memory' ? (
        <MemoryTab />
      ) : tab === 'connections' ? (
        <Stack>
          {preview && whatsapp.isPending ? (
            <Notice>
              <Trans>Loading WhatsApp settings…</Trans>
            </Notice>
          ) : null}
          {preview && whatsapp.error ? (
            <LocalizedQueryError
              error={whatsapp.error}
              title={t`Couldn’t load WhatsApp settings`}
              retry={() => void whatsapp.refetch()}
              retrying={whatsapp.isFetching}
            />
          ) : null}
          {whatsappStatus && (!preview || !whatsapp.error) ? (
            <SettingsSection title={t`Workspace agent on WhatsApp`}>
              <AgentWhatsAppSettings
                key={state.workspace.id}
                state={state}
                status={whatsappStatus}
              />
            </SettingsSection>
          ) : null}
          {admin ? (
            <>
              {/* Hidden, not removed: a key dialog stays open across a level switch. */}
              <div hidden={simple}>
                <WorkspaceKeys state={state} />
              </div>
              <SettingsSection
                title={t`Connected apps`}
                description={t`An app can only do what its permissions and the connected person’s role allow.`}
              >
                <WorkspaceConnectedApps workspaceId={state.workspace.id} />
              </SettingsSection>
            </>
          ) : null}
        </Stack>
      ) : tab === 'recording' ? (
        <RecordingSettingsPanel canEdit={admin} />
      ) : (
        <OrganizationTab state={state} />
      )}
    </SettingsFrame>
  );
}

// ---------------------------------------------------------------------------
// Members
// ---------------------------------------------------------------------------

function RoleGuide({ scope }: { scope: 'workspace' | 'organization' }) {
  const { t, i18n } = useLingui();
  const options =
    scope === 'workspace'
      ? WORKSPACE_ROLES.map((value) => ({
          value,
          label: roleLabel(i18n, value),
          hint: workspaceRoleHint(i18n, value),
        }))
      : ORGANIZATION_ROLES.map((value) => ({
          value,
          label: roleLabel(i18n, value),
          hint: organizationRoleHint(i18n, value),
        }));
  return (
    <Disclosure
      summary={
        scope === 'workspace' ? t`What workspace roles can do` : t`What organization roles can do`
      }
    >
      <dl className="space-y-2 px-3 pb-3 text-sm">
        {options.map(({ value, label, hint }) => (
          <div className="sm:grid sm:grid-cols-[5rem_1fr] sm:gap-2" key={value}>
            <dt className="font-medium">{label}</dt>
            <dd className="text-muted-foreground">{hint}</dd>
          </div>
        ))}
      </dl>
    </Disclosure>
  );
}

function WorkspaceMembers({ state }: { state: AccountState }) {
  const { t, i18n } = useLingui();
  const { preview } = useUiLanguage();
  const display = (value: string) => (preview ? isolate(value) : value);
  const date = useShortDate();
  const client = useQueryClient();
  const key = ['account', 'members', state.workspace.id];
  const members = useQuery({
    queryKey: key,
    queryFn: (context) => {
      const read = () => accountApi.members(state.workspace.id);
      return preview ? readWithStaleData(context, read) : read();
    },
  });
  const [removing, setRemoving] = useState<{ userId: string; name: string } | null>(null),
    [inviting, setInviting] = useState(false),
    [adding, setAdding] = useState(false);
  const change = useSettingsWrite('member');
  const refresh = () => client.invalidateQueries({ queryKey: key });
  const changeRole = (userId: string, role: WorkspaceRole) =>
    change.run(async () => {
      await accountApi.setMemberRole(state.workspace.id, userId, role);
      await refresh();
    });
  const blocked = change.busy || change.blocked || (preview && members.isError);
  if (!members.data)
    return (
      <SettingsSection title={t`Members`}>
        {failedToLoad(members) ? (
          <LocalizedQueryError
            error={members.error}
            title={t`Couldn’t load workspace members`}
            retry={() => void members.refetch()}
            retrying={members.isFetching}
          />
        ) : (
          <Notice>
            <Trans>Loading members…</Trans>
          </Notice>
        )}
      </SettingsSection>
    );
  const admin = members.data.role === 'admin';
  const manager = !!state.organization.role && isOrganizationManager(state.organization.role);
  const askable = members.data.members.filter((m) => isOrganizationManager(m.organizationRole));
  return (
    <SettingsSection
      title={t`Members`}
      actions={
        <ActionGroup label={t`Member actions`}>
          {admin && members.data.candidates.length ? (
            <Button
              touch={preview}
              disabled={blocked}
              onClick={() => {
                change.clear();
                setAdding(true);
              }}
            >
              <Trans>Add member</Trans>
            </Button>
          ) : null}
          {manager ? (
            <Button
              touch={preview}
              disabled={blocked}
              variant="primary"
              onClick={() => setInviting(true)}
            >
              <Trans>Invite</Trans>
            </Button>
          ) : null}
        </ActionGroup>
      }
    >
      <SettingsWriteError failure={change.failure} onDismiss={change.clear} />
      {preview && members.error ? (
        <LocalizedQueryError
          error={members.error}
          title={t`Couldn’t load workspace members`}
          retry={() => void members.refetch()}
          retrying={members.isFetching}
        />
      ) : null}
      <Table
        stackOnMobile={preview}
        label={t`Workspace members`}
        headers={[{ label: t`Person` }, { label: t`Role` }, { label: t`Joined` }, { label: '' }]}
      >
        {members.data.members.map((m) => {
          const throughOrganization = isOrganizationManager(m.organizationRole);
          const you = m.userId === state.account.user.id;
          return (
            <Tr key={m.userId}>
              <Td first>
                <span className="block wrap-anywhere">
                  <bdi dir="auto">{m.name}</bdi>
                  {you ? (
                    <span className="text-muted-foreground">
                      {' '}
                      <Trans>(you)</Trans>
                    </span>
                  ) : null}
                </span>
                <span className="block text-xs font-normal text-muted-foreground wrap-anywhere">
                  <bdi dir="ltr">{m.email}</bdi>
                </span>
              </Td>
              <Td mobileLabel={preview ? t`Role` : undefined}>
                {throughOrganization ? (
                  <span title={organizationRoleHint(i18n, m.organizationRole)}>
                    <Trans>Admin in every workspace</Trans>
                  </span>
                ) : admin && !you ? (
                  <SelectMenu
                    localized
                    disabled={blocked}
                    label={t`Role for ${display(m.name)}`}
                    size="small"
                    options={workspaceRoleOptions(i18n)}
                    value={m.role}
                    onChange={(role) => void changeRole(m.userId, role as WorkspaceRole)}
                  />
                ) : (
                  <span title={workspaceRoleHint(i18n, m.role)}>{roleLabel(i18n, m.role)}</span>
                )}
              </Td>
              <Td mobileLabel={preview ? t`Joined` : undefined}>{date(m.joinedAt)}</Td>
              <Td>
                {admin && !throughOrganization && !you ? (
                  <Button
                    touch={preview}
                    size="small"
                    variant="ghost"
                    disabled={blocked}
                    aria-label={preview ? t`Remove ${display(m.name)}` : undefined}
                    onClick={() => {
                      change.clear();
                      setRemoving({ userId: m.userId, name: m.name });
                    }}
                  >
                    <Trans>Remove</Trans>
                  </Button>
                ) : null}
              </Td>
            </Tr>
          );
        })}
      </Table>
      <RoleGuide scope="workspace" />
      {!manager ? (
        <p className="text-sm text-muted-foreground">
          {askable.length
            ? t`To invite someone new, ask ${preview ? new Intl.ListFormat(i18n.locale, { type: 'disjunction' }).format(askable.map((m) => isolate(m.name))) : askable.map((m) => m.name).join(' or ')}.`
            : t`To invite someone new, ask an organization admin.`}
        </p>
      ) : null}
      {members.data.invitations.length ? (
        <Invitations
          invitations={members.data.invitations}
          organizationId={state.organization.id}
          canRevoke={manager}
          onChange={refresh}
        />
      ) : null}
      <SettingsDialog
        open={removing !== null}
        closeDisabled={change.busy}
        onOpenChange={(open) => !open && !change.busy && setRemoving(null)}
        title={t`Remove ${display(removing?.name ?? '')} from ${display(state.workspace.name)}?`}
        description={t`They lose access at their next request. Agent keys they created keep working, and their past changes keep their name.`}
      >
        <Button
          touch={preview}
          variant="destructive"
          disabled={blocked}
          onClick={async () => {
            if (!removing) return;
            const target = removing.userId;
            if (
              await change.run(async () => {
                await accountApi.removeMember(state.workspace.id, target);
                await refresh();
              })
            )
              setRemoving(null);
          }}
        >
          <Trans>Remove</Trans>
        </Button>
        <SettingsWriteError failure={change.failure} />
      </SettingsDialog>
      <AddMember
        open={adding}
        onOpenChange={setAdding}
        candidates={members.data.candidates}
        busy={change.busy}
        blocked={blocked}
        failure={change.failure}
        onAdd={async (userId, role) => {
          if (await changeRole(userId, role)) setAdding(false);
        }}
      />
      <InviteDialog
        open={inviting}
        onOpenChange={(open) => {
          setInviting(open);
          if (!open) void refresh();
        }}
        organizationId={state.organization.id}
        workspace={{ id: state.workspace.id, name: state.workspace.name }}
        canInviteOwner={state.organization.role === 'owner'}
      />
    </SettingsSection>
  );
}

function AddMember({
  open,
  onOpenChange,
  candidates,
  onAdd,
  busy,
  blocked,
  failure,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  candidates: { userId: string; name: string; email: string }[];
  busy: boolean;
  blocked: boolean;
  failure: SettingsFailure | null;
  onAdd: (userId: string, role: WorkspaceRole) => Promise<void>;
}) {
  const { t, i18n } = useLingui();
  const { preview } = useUiLanguage();
  const [person, setPerson] = useState<string | null>(null),
    [role, setRole] = useState<WorkspaceRole>('editor');
  return (
    <SettingsDialog
      open={open}
      onOpenChange={(next) => !busy && onOpenChange(next)}
      closeDisabled={busy}
      title={t`Add someone from your organization`}
    >
      <Stack>
        <SelectMenu
          localized
          disabled={busy}
          label={t`Person`}
          fill
          placeholder={t`Choose a person…`}
          options={candidates.map((c) => ({
            value: c.userId,
            label: c.name || c.email,
            hint: c.email,
          }))}
          value={person}
          onChange={setPerson}
        />
        <SelectMenu
          localized
          disabled={busy}
          label={t`Role`}
          fill
          options={workspaceRoleOptions(i18n)}
          value={role}
          onChange={(v) => setRole(v as WorkspaceRole)}
        />
        <Button
          touch={preview}
          variant="primary"
          disabled={!person || blocked || !candidates.some((c) => c.userId === person)}
          onClick={() => person && void onAdd(person, role)}
        >
          <Trans>Add</Trans>
        </Button>
        <SettingsWriteError failure={failure} />
      </Stack>
    </SettingsDialog>
  );
}

function InviteDialog({
  open,
  onOpenChange,
  organizationId,
  workspace,
  canInviteOwner,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  organizationId: string;
  /** Invite to this workspace with a role; without it, to the organization only. */
  workspace?: { id: string; name: string };
  canInviteOwner: boolean;
}) {
  const { t, i18n } = useLingui();
  const { preview } = useUiLanguage();
  const display = (value: string) => (preview ? isolate(value) : value);
  const [link, setLink] = useState(''),
    [role, setRole] = useState<string>(workspace ? 'editor' : 'member');
  const write = useSettingsWrite('invite');
  const providers = providerNames(useAccount()?.account.providers ?? [], i18n);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const email = (e.currentTarget.elements.namedItem('email') as HTMLInputElement).value.trim();
    await write.run(async () => {
      const organizationRole: OrganizationRole = workspace ? 'member' : (role as OrganizationRole);
      const created = await accountApi.invite(organizationId, {
        email,
        role: organizationRole,
        workspaces: workspace ? [{ workspaceId: workspace.id, role: role as WorkspaceRole }] : [],
      });
      setLink(created.link);
    });
  }
  const roleOptions = workspace
    ? workspaceRoleOptions(i18n)
    : organizationRoleOptions(i18n, canInviteOwner);
  function changeOpen(next: boolean) {
    if (write.busy) return;
    onOpenChange(next);
    if (!next) {
      setLink('');
      write.clear();
    }
  }
  return (
    <SettingsDialog
      open={open}
      closeDisabled={write.busy}
      onOpenChange={changeOpen}
      title={workspace ? t`Invite someone to ${display(workspace.name)}` : t`Invite someone`}
      description={t`Retainer gives you a link to send them. They sign in with the ${providers} account for that email to accept.`}
    >
      {link ? (
        <Stack>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Code>
              <bdi dir="ltr">{link}</bdi>
            </Code>
            <CopyButton localized value={link} label={t`Copy invitation link`} />
          </div>
          <Muted small>
            <Trans>The link works once, for 7 days. You won't see it again.</Trans>
          </Muted>
          <Button touch={preview} onClick={() => changeOpen(false)}>
            <Trans>Done</Trans>
          </Button>
        </Stack>
      ) : (
        <form onSubmit={(e) => void submit(e)}>
          <Stack>
            <Label htmlFor="invite-email">
              <Trans>Email</Trans>
              <Input
                touch={preview}
                id="invite-email"
                name="email"
                type="email"
                dir="ltr"
                disabled={write.busy}
                required
                autoFocus
              />
            </Label>
            <SelectMenu
              localized
              disabled={write.busy}
              label={t`Role`}
              fill
              options={roleOptions}
              value={role}
              onChange={setRole}
            />
            <SettingsWriteError failure={write.failure} />
            <Button
              touch={preview}
              type="submit"
              variant="primary"
              disabled={write.busy || write.blocked}
            >
              {write.busy ? t`Creating…` : t`Create invitation link`}
            </Button>
          </Stack>
        </form>
      )}
    </SettingsDialog>
  );
}

function Invitations({
  invitations,
  organizationId,
  canRevoke,
  onChange,
}: {
  invitations: PendingInvitation[];
  organizationId: string;
  canRevoke: boolean;
  onChange: () => Promise<unknown>;
}) {
  const { t } = useLingui();
  const date = useShortDate();
  const { preview } = useUiLanguage();
  const write = useSettingsWrite('revokeInvite');
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-sm font-medium">
        <Trans>Waiting to accept</Trans>
      </h3>
      <SettingsWriteError failure={write.failure} />
      <Table
        stackOnMobile={preview}
        label={preview ? t`Waiting to accept` : undefined}
        headers={[
          { label: t`Email` },
          { label: t`Invited by` },
          { label: t`Expires` },
          { label: '' },
        ]}
      >
        {invitations.map((i) => (
          <Tr key={i.id}>
            <Td first>
              <bdi dir="ltr">{i.email}</bdi>
            </Td>
            <Td mobileLabel={preview ? t`Invited by` : undefined}>
              <bdi dir="auto">
                {/* i18n-lint-ignore: empty-value dash */}
                {i.invitedBy ?? '—'}
              </bdi>
            </Td>
            <Td mobileLabel={preview ? t`Expires` : undefined}>{date(i.expiresAt)}</Td>
            <Td>
              {canRevoke ? (
                <Button
                  touch={preview}
                  size="small"
                  variant="ghost"
                  disabled={write.busy || write.blocked}
                  aria-label={preview ? t`Revoke invitation for ${isolate(i.email)}` : undefined}
                  onClick={() =>
                    void write.run(async () => {
                      await accountApi.revokeInvitation(organizationId, i.id);
                      await onChange();
                    })
                  }
                >
                  <Trans context="invitation">Revoke</Trans>
                </Button>
              ) : null}
            </Td>
          </Tr>
        ))}
      </Table>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

function WorkspaceKeys({ state }: { state: AccountState }) {
  const { t, i18n } = useLingui();
  const { preview } = useUiLanguage();
  const display = (value: string) => (preview ? isolate(value) : value);
  const date = useShortDate();
  const client = useQueryClient();
  const key = ['account', 'keys', state.workspace.id];
  const keys = useQuery({
    queryKey: key,
    queryFn: (context) => {
      const read = () => accountApi.keys(state.workspace.id);
      return preview ? readWithStaleData(context, read) : read();
    },
  });
  const [creating, setCreating] = useState(false),
    [revoking, setRevoking] = useState<WorkspaceKey | null>(null);
  const write = useSettingsWrite('revokeKey');
  const blocked = write.busy || write.blocked || (preview && keys.isError);
  const refresh = () => client.invalidateQueries({ queryKey: key });
  const active = keys.data?.keys.filter((k) => !k.revokedAt) ?? [];
  return (
    <SettingsSection
      title={t`API keys`}
      actions={
        <Button
          touch={preview}
          variant="primary"
          disabled={blocked || (preview && !keys.data)}
          onClick={() => setCreating(true)}
        >
          <Trans>Create key</Trans>
        </Button>
      }
    >
      <SettingsWriteError failure={write.failure} />
      {preview && keys.data && keys.error ? (
        <LocalizedQueryError
          error={keys.error}
          title={t`Couldn’t load API keys`}
          retry={() => void keys.refetch()}
          retrying={keys.isFetching}
        />
      ) : null}
      {!keys.data ? (
        failedToLoad(keys) ? (
          <LocalizedQueryError
            error={keys.error}
            title={t`Couldn’t load API keys`}
            retry={() => void keys.refetch()}
            retrying={keys.isFetching}
          />
        ) : (
          <Notice>
            <Trans>Loading keys…</Trans>
          </Notice>
        )
      ) : active.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <Trans>No API keys yet</Trans>
        </p>
      ) : (
        <Table
          stackOnMobile={preview}
          label={t`Active API keys`}
          headers={[{ label: t`Name` }, { label: t`Can` }, { label: t`Created` }, { label: '' }]}
        >
          {active.map((k) => (
            <Tr key={k.id}>
              <Td first>
                <bdi dir="auto" className="block wrap-anywhere">
                  {k.name}
                </bdi>
                <span className="block font-mono text-xs font-normal text-muted-foreground">
                  <bdi dir="ltr">
                    {/* i18n-lint-ignore: API key redaction marker */}
                    {k.prefix}…
                  </bdi>
                </span>
                {k.worksFor ? (
                  <span className="block text-xs font-normal text-muted-foreground wrap-anywhere">
                    <Trans>
                      Works for <bdi dir="auto">{k.worksFor.name}</bdi>
                    </Trans>
                  </span>
                ) : null}
              </Td>
              <Td mobileLabel={preview ? t`Can` : undefined}>{keyAccessWords(i18n, k.scopes)}</Td>
              <Td mobileLabel={preview ? t`Created` : undefined}>
                {date(k.createdAt)}
                {k.createdBy ? (
                  <span className="text-muted-foreground">
                    {' '}
                    <Trans>
                      by <bdi dir="auto">{k.createdBy.name}</bdi>
                    </Trans>
                  </span>
                ) : null}
              </Td>
              <Td>
                <Button
                  touch={preview}
                  size="small"
                  variant="ghost"
                  disabled={blocked}
                  aria-label={preview ? t`Revoke ${display(k.name)}` : undefined}
                  onClick={() => setRevoking(k)}
                >
                  <Trans>Revoke</Trans>
                </Button>
              </Td>
            </Tr>
          ))}
        </Table>
      )}
      <CreateKey
        open={creating}
        onOpenChange={(open) => {
          setCreating(open);
          if (!open) void refresh();
        }}
        workspaceId={state.workspace.id}
      />
      <SettingsDialog
        open={revoking !== null}
        closeDisabled={write.busy}
        onOpenChange={(open) => !open && !write.busy && setRevoking(null)}
        title={t`Revoke ${display(revoking?.name ?? '')}?`}
        description={t`It stops working at once. Anything using it will need a new key.`}
      >
        <Button
          touch={preview}
          variant="destructive"
          disabled={blocked}
          onClick={async () => {
            if (!revoking) return;
            const id = revoking.id;
            if (
              await write.run(async () => {
                await accountApi.revokeKey(state.workspace.id, id);
                await refresh();
              })
            )
              setRevoking(null);
          }}
        >
          <Trans>Revoke</Trans>
        </Button>
        <SettingsWriteError failure={write.failure} />
      </SettingsDialog>
    </SettingsSection>
  );
}

function WorkspaceConnectedApps({ workspaceId }: { workspaceId: string }) {
  const { t } = useLingui();
  const simple = useSimple();
  const pinnedAddress = pinnedMcpAddress(window.location.origin, workspaceId);
  return (
    <Stack>
      <ConnectedApps workspaceId={workspaceId} />
      {!simple && (
        <Stack gap="small">
          <h3 className="text-sm font-medium">
            <Trans>Workspace MCP URL</Trans>
          </h3>
          <div className="flex min-w-0 items-center justify-between gap-2 rounded-md border border-border bg-muted/50 p-2 sm:w-fit sm:max-w-full">
            <Code>
              <bdi dir="ltr">{pinnedAddress}</bdi>
            </Code>
            <CopyButton localized value={pinnedAddress} label={t`Copy address`} />
          </div>
        </Stack>
      )}
    </Stack>
  );
}

function CreateKey({
  open,
  onOpenChange,
  workspaceId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId: string;
}) {
  const { t, i18n } = useLingui();
  const { preview } = useUiLanguage();
  const [access, setAccess] = useState<KeyAccess>('write'),
    [worksForMe, setWorksForMe] = useState(false),
    [created, setCreated] = useState<string>('');
  const write = useSettingsWrite('createKey');
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const name = (e.currentTarget.elements.namedItem('name') as HTMLInputElement).value.trim();
    await write.run(async () => {
      setCreated((await accountApi.createKey(workspaceId, { name, access, worksForMe })).key);
    });
  }
  const origin = window.location.origin;
  const mcpInstructions = `URL: ${origin}/mcp\nHeader: Authorization: Bearer ${created}`;
  const restInstructions = `curl ${origin}/v1/me \\\n  -H "Authorization: Bearer ${created}"`;
  function changeOpen(next: boolean) {
    if (write.busy) return;
    onOpenChange(next);
    if (!next) {
      setCreated('');
      write.clear();
      setWorksForMe(false);
    }
  }
  return (
    <SettingsDialog
      open={open}
      closeDisabled={write.busy}
      onOpenChange={changeOpen}
      title={created ? t`Your new key` : t`Create an API key`}
      description={
        created
          ? t`Copy it now. You won't see it again; if it's lost, revoke it and create another.`
          : t`Name it after the agent or app that will use it.`
      }
    >
      {created ? (
        <Stack>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Code>
              <bdi dir="ltr">{created}</bdi>
            </Code>
            <CopyButton localized value={created} label={t`Copy key`} />
          </div>
          <Instructions title={t`Connect over MCP`}>{mcpInstructions}</Instructions>
          <Instructions title={t`Call the REST API`}>{restInstructions}</Instructions>
          <Button touch={preview} onClick={() => changeOpen(false)}>
            <Trans>Done</Trans>
          </Button>
        </Stack>
      ) : (
        <form onSubmit={(e) => void submit(e)}>
          <Stack>
            <Label htmlFor="key-name">
              <Trans>Name</Trans>
              <Input
                touch={preview}
                id="key-name"
                name="name"
                dir="auto"
                disabled={write.busy}
                required
                maxLength={200}
                autoFocus
                placeholder={t`Sales agent`}
              />
            </Label>
            <Segmented
              disabled={write.busy}
              className={
                preview
                  ? 'flex-wrap [&>button]:h-auto [&>button]:min-h-8 [&>button]:whitespace-normal [&>button]:pointer-coarse:min-h-11'
                  : undefined
              }
              label={t`What it can do`}
              value={access}
              options={keyAccessOptions(i18n)}
              onChange={setAccess}
            />
            <Checkbox
              disabled={write.busy}
              checked={worksForMe}
              onChange={(e) => setWorksForMe(e.target.checked)}
              label={t`This agent works for me`}
              description={t`It can read and write your personal memory here, which only you and your agents see. Leave it off for a key a team or a service shares.`}
            />
            <SettingsWriteError failure={write.failure} />
            <Button
              touch={preview}
              type="submit"
              variant="primary"
              disabled={write.busy || write.blocked}
            >
              {write.busy ? t`Creating…` : t`Create key`}
            </Button>
          </Stack>
        </form>
      )}
    </SettingsDialog>
  );
}

function Instructions({ title, children }: { title: string; children: string }) {
  const { t } = useLingui();
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2 text-sm font-medium">
        {title}
        <CopyButton localized value={children} label={t`Copy: ${title}`} />
      </div>
      <pre dir="ltr" className="overflow-x-auto rounded-md bg-muted p-2 font-mono text-xs">
        {children}
      </pre>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Workspace
// ---------------------------------------------------------------------------

function WorkspacePreferences({ state }: { state: AccountState }) {
  const { t, i18n } = useLingui();
  const { preview } = useUiLanguage();
  const { session } = useWorkspace();
  const write = useSettingsWrite('rename', true);
  const saving = write.busy || write.blocked;
  usePageShortcuts(
    saving
      ? undefined
      : { label: t`Workspace settings`, entries: [[t`Save workspace name`, SAVE_SHORTCUT]] },
  );
  const canDelete = !!state.organization.role && isOrganizationManager(state.organization.role);
  async function rename(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (saving) return;
    const name = (e.currentTarget.elements.namedItem('name') as HTMLInputElement).value.trim();
    await write.run(async () => {
      await accountApi.renameWorkspace(state.workspace.id, name);
      // The name is in the sidebar and the switcher; a reload shows it everywhere.
      window.location.reload();
    });
  }
  return (
    <>
      <SettingsSection
        title={t`Workspace name`}
        description={t`Renaming keeps the workspace address, so links and agents keep working.`}
      >
        <form onSubmit={(e) => void rename(e)} onKeyDown={(event) => submitOnShortcut(event, 's')}>
          <Stack>
            <div className="flex w-full max-w-md items-center gap-2">
              <Input
                touch={preview}
                name="name"
                dir="auto"
                disabled={write.busy}
                aria-label={t`Workspace name`}
                required
                maxLength={200}
                defaultValue={state.workspace.name}
              />
              <Button
                touch={preview}
                type="submit"
                disabled={saving}
                shortcut={saving ? null : SAVE_SHORTCUT}
              >
                {write.busy ? t`Saving…` : i18n._(commonMessages.save)}
              </Button>
            </div>
            <SettingsWriteError failure={write.failure} />
          </Stack>
        </form>
      </SettingsSection>
      {session.jobsAvailable ? (
        <SettingsSection title={t`Time zone`}>
          <TimeZoneSetting />
        </SettingsSection>
      ) : null}
      <SimpleSidebarSetting />
      {canDelete ? <DeleteWorkspace state={state} /> : null}
    </>
  );
}

/**
 * Deleting a workspace (4.5): for organization owners and admins, who type
 * its name to confirm. It is gone at once and removed for good 7 days later.
 */
function DeleteWorkspace({ state }: { state: AccountState }) {
  const { t } = useLingui();
  const { preview } = useUiLanguage();
  const display = (value: string) => (preview ? isolate(value) : value);
  const [open, setOpen] = useState(false),
    [typed, setTyped] = useState('');
  const write = useSettingsWrite('deleteWorkspace', true);
  const busy = write.busy || write.blocked;
  const name = state.workspace.name;
  const matches = typed.trim() === name.trim();
  async function remove() {
    await write.run(async () => {
      await accountApi.deleteWorkspace(state.workspace.id, typed);
      // Starts the app again outside this workspace, which no longer exists.
      window.location.assign('/app/');
    });
  }
  return (
    <SettingsSection
      title={t`Delete workspace`}
      description={t`Remove access for everyone. An operator can restore the workspace within 7 days.`}
      actions={
        <ActionGroup>
          <Button
            touch={preview}
            variant="ghost"
            className="text-destructive hover:text-destructive"
            onClick={() => setOpen(true)}
          >
            <Trans>Delete workspace</Trans>
          </Button>
        </ActionGroup>
      }
    >
      <SettingsDialog
        open={open}
        closeDisabled={write.busy}
        onOpenChange={(next) => {
          if (write.busy) return;
          setOpen(next);
          if (!next) {
            setTyped('');
            write.clear();
          }
        }}
        title={t`Delete ${display(name)}?`}
        description={t`Everyone loses access immediately, including API keys and connected apps. An operator can restore the workspace within 7 days. After that, its data is permanently deleted.`}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (matches && !busy) void remove();
          }}
        >
          <Stack>
            <Label htmlFor="delete-workspace-name">
              <Trans>Type the workspace's name to confirm</Trans>
              <Input
                touch={preview}
                id="delete-workspace-name"
                dir="auto"
                autoComplete="off"
                disabled={write.busy}
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                placeholder={name}
              />
            </Label>
            <SettingsWriteError failure={write.failure} />
            <ActionGroup>
              <Button
                touch={preview}
                type="submit"
                variant="destructive"
                disabled={!matches || busy}
              >
                <Trans>Delete workspace</Trans>
              </Button>
            </ActionGroup>
          </Stack>
        </form>
      </SettingsDialog>
    </SettingsSection>
  );
}

// ---------------------------------------------------------------------------
// Organization
// ---------------------------------------------------------------------------

function OrganizationTab({ state }: { state: AccountState }) {
  const { t, i18n } = useLingui();
  const { preview } = useUiLanguage();
  const display = (value: string) => (preview ? isolate(value) : value);
  const client = useQueryClient();
  const key = ['account', 'organization', state.organization.id];
  const details = useQuery({
    queryKey: key,
    queryFn: (context) => {
      const read = () => accountApi.organization(state.organization.id);
      return preview ? readWithStaleData(context, read) : read();
    },
  });
  const [inviting, setInviting] = useState(false),
    [removing, setRemoving] = useState<{ userId: string; name: string } | null>(null);
  const refresh = () => client.invalidateQueries({ queryKey: key });
  const owner = state.organization.role === 'owner';
  const rename = useSettingsWrite('rename');
  const change = useSettingsWrite('member');
  const blocked =
    rename.busy || rename.blocked || change.busy || change.blocked || (preview && details.isError);
  usePageShortcuts(
    owner && details.data && !blocked
      ? { label: t`Organization settings`, entries: [[t`Save organization name`, SAVE_SHORTCUT]] }
      : undefined,
  );
  if (!details.data)
    return failedToLoad(details) ? (
      <LocalizedQueryError
        error={details.error}
        title={t`Couldn’t load organization settings`}
        retry={() => void details.refetch()}
        retrying={details.isFetching}
      />
    ) : (
      <Notice>
        <Trans>Loading the organization…</Trans>
      </Notice>
    );
  const org = details.data;
  const run = (action: () => Promise<unknown>) =>
    change.run(async () => {
      await action();
      await refresh();
    });
  return (
    <Stack>
      <SettingsWriteError failure={rename.failure} onDismiss={rename.clear} />
      <SettingsWriteError failure={change.failure} onDismiss={change.clear} />
      {preview && details.error ? (
        <LocalizedQueryError
          error={details.error}
          title={t`Couldn’t load organization settings`}
          retry={() => void details.refetch()}
          retrying={details.isFetching}
        />
      ) : null}
      <SettingsSection title={t`Organization name`}>
        {owner ? (
          <form
            className="flex w-full max-w-md items-center gap-2"
            onKeyDown={(event) => submitOnShortcut(event, 's')}
            onSubmit={(e) => {
              e.preventDefault();
              if (blocked) return;
              const name = (e.currentTarget.elements.namedItem('name') as HTMLInputElement).value;
              void rename.run(async () => {
                await accountApi.renameOrganization(org.id, name);
                await refresh();
              });
            }}
          >
            <Input
              touch={preview}
              name="name"
              dir="auto"
              aria-label={t`Organization name`}
              required
              defaultValue={org.name}
            />
            <Button
              touch={preview}
              type="submit"
              disabled={blocked}
              shortcut={blocked ? null : SAVE_SHORTCUT}
            >
              {i18n._(commonMessages.save)}
            </Button>
          </form>
        ) : (
          <p className="text-sm">
            <bdi dir="auto">{org.name}</bdi>
          </p>
        )}
      </SettingsSection>
      <SettingsSection
        title={t`People`}
        actions={
          <Button
            touch={preview}
            variant="primary"
            disabled={blocked}
            onClick={() => setInviting(true)}
          >
            <Trans>Invite</Trans>
          </Button>
        }
      >
        <Table
          stackOnMobile={preview}
          label={t`Organization people`}
          headers={[
            { label: t`Person` },
            { label: t`Role` },
            { label: t`Workspaces` },
            { label: '' },
          ]}
        >
          {org.members.map((m) => {
            const you = m.userId === state.account.user.id;
            // Owners manage owners; owners and admins manage everyone else.
            const manageable = !you && (owner || m.role !== 'owner');
            return (
              <Tr key={m.userId}>
                <Td first>
                  <span className="block wrap-anywhere">
                    <bdi dir="auto">{m.name}</bdi>
                    {you ? (
                      <span className="text-muted-foreground">
                        {' '}
                        <Trans>(you)</Trans>
                      </span>
                    ) : null}
                  </span>
                  <span className="block text-xs font-normal text-muted-foreground wrap-anywhere">
                    <bdi dir="ltr">{m.email}</bdi>
                  </span>
                </Td>
                <Td mobileLabel={preview ? t`Role` : undefined}>
                  {manageable ? (
                    <SelectMenu
                      localized
                      disabled={blocked}
                      label={t`Organization role for ${display(m.name)}`}
                      size="small"
                      options={organizationRoleOptions(i18n, owner)}
                      value={m.role}
                      onChange={(role) =>
                        void run(() =>
                          accountApi.setOrganizationRole(
                            org.id,
                            m.userId,
                            role as OrganizationRole,
                          ),
                        )
                      }
                    />
                  ) : (
                    <span title={organizationRoleHint(i18n, m.role)}>
                      {roleLabel(i18n, m.role)}
                    </span>
                  )}
                </Td>
                <Td mobileLabel={preview ? t`Workspaces` : undefined}>
                  {m.role === 'member'
                    ? m.workspaces.length
                      ? preview
                        ? new Intl.ListFormat(i18n.locale).format(
                            m.workspaces.map(
                              (w) => t`${isolate(w.name)} (${roleLabel(i18n, w.role)})`,
                            ),
                          )
                        : m.workspaces.map((w) => `${w.name} (${w.role})`).join(', ')
                      : t`None yet`
                    : t`All, as admin`}
                </Td>
                <Td>
                  {manageable ? (
                    <Button
                      touch={preview}
                      size="small"
                      variant="ghost"
                      disabled={blocked}
                      aria-label={preview ? t`Remove ${display(m.name)}` : undefined}
                      onClick={() => {
                        change.clear();
                        setRemoving({ userId: m.userId, name: m.name });
                      }}
                    >
                      <Trans>Remove</Trans>
                    </Button>
                  ) : null}
                </Td>
              </Tr>
            );
          })}
        </Table>
        <RoleGuide scope="organization" />
        {org.invitations.length ? (
          <Invitations
            invitations={org.invitations}
            organizationId={org.id}
            canRevoke
            onChange={refresh}
          />
        ) : null}
      </SettingsSection>
      <SettingsSection title={t`Workspaces`}>
        <ul className="divide-y divide-border text-sm">
          {org.workspaces.map((w) => (
            <li
              key={w.id}
              className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2.5 first:pt-0 last:pb-0"
            >
              <a
                className="min-w-0 wrap-anywhere font-medium hover:underline"
                href={workspaceHref(w.slug)}
              >
                <bdi dir="auto">{w.name}</bdi>
              </a>
              <span className="text-muted-foreground">
                <Plural value={w.members} one="# assigned member" other="# assigned members" />
              </span>
            </li>
          ))}
        </ul>
      </SettingsSection>
      <SettingsDialog
        open={removing !== null}
        closeDisabled={change.busy}
        onOpenChange={(open) => !open && !change.busy && setRemoving(null)}
        title={t`Remove ${display(removing?.name ?? '')} from ${display(org.name)}?`}
        description={t`This ends their role in every workspace at their next request. Agent keys they created keep working, and their past changes keep their name.`}
      >
        <Button
          touch={preview}
          variant="destructive"
          disabled={blocked}
          onClick={async () => {
            if (!removing) return;
            const id = removing.userId;
            if (await run(() => accountApi.removeFromOrganization(org.id, id))) setRemoving(null);
          }}
        >
          <Trans>Remove</Trans>
        </Button>
        <SettingsWriteError failure={change.failure} />
      </SettingsDialog>
      <InviteDialog
        open={inviting}
        onOpenChange={(open) => {
          setInviting(open);
          if (!open) void refresh();
        }}
        organizationId={org.id}
        canInviteOwner={owner}
      />
    </Stack>
  );
}

export function NewWorkspaceDialog({
  open,
  onOpenChange,
  organizationId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  organizationId: string;
}): ReactNode {
  const { t } = useLingui();
  const { preview } = useUiLanguage();
  const write = useSettingsWrite('createWorkspace', true);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const values = new FormData(e.currentTarget);
    const name = String(values.get('name') ?? '').trim();
    const template = String(values.get('template') ?? '') || undefined;
    await write.run(async () => {
      const workspace = await accountApi.createWorkspace({ name, organizationId, template });
      window.location.assign(workspaceHref(workspace.slug));
    });
  }
  return (
    <SettingsDialog
      open={open}
      closeDisabled={write.busy || write.blocked}
      onOpenChange={(next) => !write.busy && !write.blocked && onOpenChange(next)}
      title={t`New workspace`}
    >
      <form onSubmit={(e) => void submit(e)}>
        <Stack>
          <Label htmlFor="new-workspace-name">
            <Trans>Name</Trans>
            <Input
              touch={preview}
              id="new-workspace-name"
              name="name"
              dir="auto"
              disabled={write.busy}
              required
              maxLength={200}
              autoFocus
            />
          </Label>
          <WorkspaceTemplateField />
          <SettingsWriteError failure={write.failure} />
          <Button
            touch={preview}
            type="submit"
            variant="primary"
            disabled={write.busy || write.blocked}
          >
            {write.busy ? t`Creating…` : t`Create workspace`}
          </Button>
        </Stack>
      </form>
    </SettingsDialog>
  );
}
