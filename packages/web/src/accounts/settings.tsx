import {
  isOrganizationManager,
  type KeyAccess,
  ORGANIZATION_ROLE_DESCRIPTIONS,
  type OrganizationRole,
  pinnedMcpAddress,
  WORKSPACE_ROLE_DESCRIPTIONS,
  type WorkspaceRole,
} from '@retainer/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, type ReactNode, useState } from 'react';
import {
  account as accountApi,
  type PendingInvitation,
  type WorkspaceKey,
  workspaceHref,
} from '../api/account.js';
import { api, useWorkspace } from '../api/client.js';
import { RecordingSettingsPanel } from '../routes/recordings/settings.js';
import { failedToLoad, QueryError, useView } from '../routes/state.js';
import {
  ActionGroup,
  Button,
  Checkbox,
  Code,
  CopyButton,
  Dialog,
  Disclosure,
  Input,
  Label,
  Muted,
  Notice,
  Page,
  Segmented,
  SelectMenu,
  Stack,
  Table,
  Tabs,
  Td,
  Tr,
} from '../ui/index.js';
import { SAVE_SHORTCUT, submitOnShortcut } from '../ui/keyboard.js';
import { SettingsSection } from '../ui/settings-section.js';
import { usePageShortcuts } from '../ui/shortcut-page.js';
import { ConnectedApps } from './connections.js';
import { type AccountState, useAccount } from './context.js';
import { ExtensionAiSetting } from './extension-ai.js';
import {
  capital,
  shortDate as date,
  KEY_ACCESS_OPTIONS,
  keyAccessWords,
  organizationRoleOptions,
  providerNames,
  WORKSPACE_ROLE_OPTIONS,
} from './format.js';
import { MemoryTab } from './memory.js';
import { TimeZoneSetting } from './time-zone.js';
import { AgentWhatsAppSettings } from './whatsapp.js';
import { WorkspaceTemplateField } from './workspace-template.js';

/** `/app/w/<slug>/settings`: people, agents and the workspace (accounts spec 5.1). */

type Tab = 'workspace' | 'memory' | 'connections' | 'recording' | 'organization';

const legacyTabs = new Map<string, Tab>([
  ['members', 'workspace'],
  ['agents', 'connections'],
  ['whatsapp', 'connections'],
]);

export function SettingsPage() {
  const state = useAccount();
  const { session } = useWorkspace();
  const { search, setSearch } = useView();
  const managesOrganization =
    !!state?.organization.role && isOrganizationManager(state.organization.role);
  const organization = useQuery({
    queryKey: ['account', 'organization', state?.organization.id],
    queryFn: () => accountApi.organization(state?.organization.id ?? ''),
    enabled: managesOrganization,
  });
  const whatsapp = useQuery({
    queryKey: ['agent-whatsapp', state?.workspace.id],
    queryFn: ({ signal }) => api.agentWhatsApp(signal),
    enabled: !!state && !state.staff,
  });
  if (!state)
    return (
      <Page title="Settings">
        <Stack>
          <Notice>
            Settings are for accounts. With an API key, your operator manages people and keys with
            the command line.
          </Notice>
          {session.scopes.includes('admin') ? (
            <>
              <RecordingSettingsPanel canEdit />
              <SettingsSection title="Extension AI">
                <ExtensionAiSetting />
              </SettingsSection>
            </>
          ) : null}
        </Stack>
      </Page>
    );
  const admin = state.workspace.role === 'admin';
  if (state.staff)
    return (
      <Page title="Settings" description={state.workspace.name}>
        <Stack>
          <SettingsSection title="Extension AI">
            <ExtensionAiSetting />
          </SettingsSection>
          <MemoryTab />
          <RecordingSettingsPanel canEdit />
          {session.jobsAvailable || session.routinesAvailable ? (
            <SettingsSection title="Time zone">
              <TimeZoneSetting />
            </SettingsSection>
          ) : null}
        </Stack>
      </Page>
    );
  // Hidden while the organization is one person with one workspace (A5).
  const showOrganization =
    !!organization.data &&
    (organization.data.members.length > 1 || organization.data.workspaces.length > 1);
  const whatsappStatus = whatsapp.data?.available ? whatsapp.data : undefined;
  const tabs: { value: Tab; label: string; hint: string }[] = [
    {
      value: 'workspace',
      label: 'Workspace',
      hint: admin
        ? 'Members, roles and workspace settings'
        : 'Who has access to this workspace, and their roles',
    },
    {
      value: 'memory',
      label: 'Memory',
      hint: 'What agents remember about this workspace and about you',
    },
    ...(admin || whatsappStatus
      ? [
          {
            value: 'connections' as const,
            label: 'Connections',
            hint: admin
              ? `${whatsappStatus ? 'WhatsApp, ' : ''}API keys and connected apps`
              : 'Chat privately with your workspace agent on WhatsApp',
          },
        ]
      : []),
    ...(admin
      ? ([
          {
            value: 'recording',
            label: 'Recording',
            hint: 'Recording meetings, and how long their audio is kept',
          },
        ] as const)
      : []),
    ...(showOrganization
      ? ([
          {
            value: 'organization',
            label: 'Organization',
            hint: 'Everyone in the organization, invitations and workspaces',
          },
        ] as const)
      : []),
  ];
  const requestedTab = search.tab && (legacyTabs.get(search.tab) ?? search.tab);
  const tab = tabs.find((t) => t.value === requestedTab)?.value ?? 'workspace';
  return (
    <Page title="Settings" description={state.workspace.name}>
      <Tabs items={tabs} value={tab} onChange={(v) => void setSearch({ tab: v })} sticky wrap />
      {tab === 'workspace' ? (
        <Stack>
          <WorkspaceMembers state={state} />
          {admin ? <WorkspacePreferences state={state} /> : null}
        </Stack>
      ) : tab === 'memory' ? (
        <MemoryTab />
      ) : tab === 'connections' ? (
        <Stack>
          {whatsappStatus ? (
            <SettingsSection title="Workspace agent on WhatsApp">
              <AgentWhatsAppSettings
                key={state.workspace.id}
                state={state}
                status={whatsappStatus}
              />
            </SettingsSection>
          ) : null}
          {admin ? (
            <>
              <WorkspaceKeys state={state} />
              <SettingsSection
                title="Connected apps"
                description="An app can only do what its permissions and the connected person’s role allow."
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
    </Page>
  );
}

// ---------------------------------------------------------------------------
// Members
// ---------------------------------------------------------------------------

function RoleGuide({ scope }: { scope: 'workspace' | 'organization' }) {
  const descriptions =
    scope === 'workspace' ? WORKSPACE_ROLE_DESCRIPTIONS : ORGANIZATION_ROLE_DESCRIPTIONS;
  return (
    <Disclosure summary={`What ${scope} roles can do`}>
      <dl className="space-y-2 px-3 pb-3 text-sm">
        {Object.entries(descriptions).map(([role, description]) => (
          <div className="sm:grid sm:grid-cols-[5rem_1fr] sm:gap-2" key={role}>
            <dt className="font-medium">{capital(role)}</dt>
            <dd className="text-muted-foreground">{description}</dd>
          </div>
        ))}
      </dl>
    </Disclosure>
  );
}

function WorkspaceMembers({ state }: { state: AccountState }) {
  const client = useQueryClient();
  const key = ['account', 'members', state.workspace.id];
  const members = useQuery({
    queryKey: key,
    queryFn: () => accountApi.members(state.workspace.id),
  });
  const [removing, setRemoving] = useState<{ userId: string; name: string } | null>(null),
    [inviting, setInviting] = useState(false),
    [adding, setAdding] = useState(false),
    [error, setError] = useState('');
  const refresh = () => client.invalidateQueries({ queryKey: key });
  const change = useMutation({
    mutationFn: ({ userId, role }: { userId: string; role: WorkspaceRole }) =>
      accountApi.setMemberRole(state.workspace.id, userId, role),
    onSuccess: refresh,
    onError: (e) => setError(e.message),
  });
  if (!members.data)
    return (
      <SettingsSection title="Members">
        {failedToLoad(members) ? (
          <QueryError
            error={members.error}
            title="Couldn’t load workspace members"
            retry={() => void members.refetch()}
            retrying={members.isFetching}
          />
        ) : (
          <Notice>Loading members…</Notice>
        )}
      </SettingsSection>
    );
  const admin = members.data.role === 'admin';
  const manager = !!state.organization.role && isOrganizationManager(state.organization.role);
  const askable = members.data.members.filter((m) => isOrganizationManager(m.organizationRole));
  return (
    <SettingsSection
      title="Members"
      actions={
        <ActionGroup label="Member actions">
          {admin && members.data.candidates.length ? (
            <Button onClick={() => setAdding(true)}>Add member</Button>
          ) : null}
          {manager ? (
            <Button variant="primary" onClick={() => setInviting(true)}>
              Invite
            </Button>
          ) : null}
        </ActionGroup>
      }
    >
      {error ? (
        <Notice error onDismiss={() => setError('')}>
          {error}
        </Notice>
      ) : null}
      <Table
        label="Workspace members"
        headers={[{ label: 'Person' }, { label: 'Role' }, { label: 'Joined' }, { label: '' }]}
      >
        {members.data.members.map((m) => {
          const throughOrganization = isOrganizationManager(m.organizationRole);
          const you = m.userId === state.account.user.id;
          return (
            <Tr key={m.userId}>
              <Td first>
                <span className="block">
                  {m.name}
                  {you ? <span className="text-muted-foreground"> (you)</span> : null}
                </span>
                <span className="block text-xs font-normal text-muted-foreground">{m.email}</span>
              </Td>
              <Td>
                {throughOrganization ? (
                  <span title={ORGANIZATION_ROLE_DESCRIPTIONS[m.organizationRole]}>
                    Admin in every workspace
                  </span>
                ) : admin && !you ? (
                  <SelectMenu
                    label={`Role for ${m.name}`}
                    size="small"
                    options={WORKSPACE_ROLE_OPTIONS}
                    value={m.role}
                    onChange={(role) =>
                      change.mutate({ userId: m.userId, role: role as WorkspaceRole })
                    }
                  />
                ) : (
                  <span title={WORKSPACE_ROLE_DESCRIPTIONS[m.role]}>{capital(m.role)}</span>
                )}
              </Td>
              <Td>{date(m.joinedAt)}</Td>
              <Td>
                {admin && !throughOrganization && !you ? (
                  <Button
                    size="small"
                    variant="ghost"
                    onClick={() => setRemoving({ userId: m.userId, name: m.name })}
                  >
                    Remove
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
          To invite someone new, ask{' '}
          {askable.map((m) => m.name).join(' or ') || 'an organization admin'}.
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
      <Dialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={`Remove ${removing?.name ?? ''} from ${state.workspace.name}?`}
        description="They lose access at their next request. Agent keys they created keep working, and their past changes keep their name."
      >
        <Button
          variant="destructive"
          onClick={() => {
            if (!removing) return;
            accountApi
              .removeMember(state.workspace.id, removing.userId)
              .then(refresh, (e: Error) => setError(e.message))
              .finally(() => setRemoving(null));
          }}
        >
          Remove
        </Button>
      </Dialog>
      <AddMember
        open={adding}
        onOpenChange={setAdding}
        candidates={members.data.candidates}
        onAdd={(userId, role) => change.mutateAsync({ userId, role }).then(() => setAdding(false))}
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
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  candidates: { userId: string; name: string; email: string }[];
  onAdd: (userId: string, role: WorkspaceRole) => Promise<void>;
}) {
  const [person, setPerson] = useState<string | null>(null),
    [role, setRole] = useState<WorkspaceRole>('editor');
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Add someone from your organization">
      <Stack>
        <SelectMenu
          label="Person"
          fill
          placeholder="Choose a person…"
          options={candidates.map((c) => ({
            value: c.userId,
            label: c.name || c.email,
            hint: c.email,
          }))}
          value={person}
          onChange={setPerson}
        />
        <SelectMenu
          label="Role"
          fill
          options={WORKSPACE_ROLE_OPTIONS}
          value={role}
          onChange={(v) => setRole(v as WorkspaceRole)}
        />
        <Button
          variant="primary"
          disabled={!person}
          onClick={() => person && void onAdd(person, role)}
        >
          Add
        </Button>
      </Stack>
    </Dialog>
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
  const [link, setLink] = useState(''),
    [error, setError] = useState(''),
    [role, setRole] = useState<string>(workspace ? 'editor' : 'member');
  const providers = providerNames(useAccount()?.account.providers ?? []);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const email = (e.currentTarget.elements.namedItem('email') as HTMLInputElement).value.trim();
    setError('');
    try {
      const organizationRole: OrganizationRole = workspace ? 'member' : (role as OrganizationRole);
      const created = await accountApi.invite(organizationId, {
        email,
        role: organizationRole,
        workspaces: workspace ? [{ workspaceId: workspace.id, role: role as WorkspaceRole }] : [],
      });
      setLink(created.link);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  const roleOptions = workspace ? WORKSPACE_ROLE_OPTIONS : organizationRoleOptions(canInviteOwner);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) {
          setLink('');
          setError('');
        }
      }}
      title={workspace ? `Invite someone to ${workspace.name}` : 'Invite someone'}
      description={`Retainer gives you a link to send them. They sign in with the ${providers} account for that email to accept.`}
    >
      {link ? (
        <Stack>
          <div className="flex items-center gap-2">
            <Code>{link}</Code>
            <CopyButton value={link} label="Copy invitation link" />
          </div>
          <Muted small>The link works once, for 7 days. You won't see it again.</Muted>
          <Button onClick={() => onOpenChange(false)}>Done</Button>
        </Stack>
      ) : (
        <form onSubmit={(e) => void submit(e)}>
          <Stack>
            <Label htmlFor="invite-email">
              Email
              <Input id="invite-email" name="email" type="email" required autoFocus />
            </Label>
            <SelectMenu label="Role" fill options={roleOptions} value={role} onChange={setRole} />
            {error ? <Notice error>{error}</Notice> : null}
            <Button type="submit" variant="primary">
              Create invitation link
            </Button>
          </Stack>
        </form>
      )}
    </Dialog>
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
  onChange: () => void;
}) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-sm font-medium">Waiting to accept</h3>
      <Table
        headers={[{ label: 'Email' }, { label: 'Invited by' }, { label: 'Expires' }, { label: '' }]}
      >
        {invitations.map((i) => (
          <Tr key={i.id}>
            <Td first>{i.email}</Td>
            <Td>{i.invitedBy ?? '—'}</Td>
            <Td>{date(i.expiresAt)}</Td>
            <Td>
              {canRevoke ? (
                <Button
                  size="small"
                  variant="ghost"
                  onClick={() =>
                    void accountApi.revokeInvitation(organizationId, i.id).then(onChange)
                  }
                >
                  Revoke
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
  const client = useQueryClient();
  const key = ['account', 'keys', state.workspace.id];
  const keys = useQuery({ queryKey: key, queryFn: () => accountApi.keys(state.workspace.id) });
  const [creating, setCreating] = useState(false),
    [revoking, setRevoking] = useState<WorkspaceKey | null>(null);
  const refresh = () => client.invalidateQueries({ queryKey: key });
  const active = keys.data?.keys.filter((k) => !k.revokedAt) ?? [];
  return (
    <SettingsSection
      title="API keys"
      actions={
        <Button variant="primary" onClick={() => setCreating(true)}>
          Create key
        </Button>
      }
    >
      {!keys.data ? (
        failedToLoad(keys) ? (
          <QueryError
            error={keys.error}
            title="Couldn’t load API keys"
            retry={() => void keys.refetch()}
            retrying={keys.isFetching}
          />
        ) : (
          <Notice>Loading keys…</Notice>
        )
      ) : active.length === 0 ? (
        <p className="text-sm text-muted-foreground">No API keys yet</p>
      ) : (
        <Table
          label="Active API keys"
          headers={[{ label: 'Name' }, { label: 'Can' }, { label: 'Created' }, { label: '' }]}
        >
          {active.map((k) => (
            <Tr key={k.id}>
              <Td first>
                <span className="block">{k.name}</span>
                <span className="block font-mono text-xs font-normal text-muted-foreground">
                  {k.prefix}…
                </span>
                {k.worksFor ? (
                  <span className="block text-xs font-normal text-muted-foreground">
                    Works for {k.worksFor.name}
                  </span>
                ) : null}
              </Td>
              <Td>{keyAccessWords(k.scopes)}</Td>
              <Td>
                {date(k.createdAt)}
                {k.createdBy ? (
                  <span className="text-muted-foreground"> by {k.createdBy.name}</span>
                ) : null}
              </Td>
              <Td>
                <Button size="small" variant="ghost" onClick={() => setRevoking(k)}>
                  Revoke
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
      <Dialog
        open={revoking !== null}
        onOpenChange={(open) => !open && setRevoking(null)}
        title={`Revoke ${revoking?.name ?? ''}?`}
        description="It stops working at once. Anything using it will need a new key."
      >
        <Button
          variant="destructive"
          onClick={() => {
            if (!revoking) return;
            void accountApi
              .revokeKey(state.workspace.id, revoking.id)
              .then(refresh)
              .finally(() => setRevoking(null));
          }}
        >
          Revoke
        </Button>
      </Dialog>
    </SettingsSection>
  );
}

function WorkspaceConnectedApps({ workspaceId }: { workspaceId: string }) {
  const pinnedAddress = pinnedMcpAddress(window.location.origin, workspaceId);
  return (
    <Stack>
      <ConnectedApps workspaceId={workspaceId} />
      <Stack gap="small">
        <h3 className="text-sm font-medium">Workspace MCP URL</h3>
        <div className="flex min-w-0 items-center justify-between gap-2 rounded-md border border-border bg-muted/50 p-2 sm:w-fit sm:max-w-full">
          <Code>{pinnedAddress}</Code>
          <CopyButton value={pinnedAddress} label="Copy address" />
        </div>
      </Stack>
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
  const [access, setAccess] = useState<KeyAccess>('write'),
    [worksForMe, setWorksForMe] = useState(false),
    [created, setCreated] = useState<string>(''),
    [error, setError] = useState('');
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const name = (e.currentTarget.elements.namedItem('name') as HTMLInputElement).value.trim();
    setError('');
    try {
      setCreated((await accountApi.createKey(workspaceId, { name, access, worksForMe })).key);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  const origin = window.location.origin;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) {
          setCreated('');
          setError('');
          setWorksForMe(false);
        }
      }}
      title={created ? 'Your new key' : 'Create an API key'}
      description={
        created
          ? "Copy it now. You won't see it again; if it's lost, revoke it and create another."
          : 'Name it after the agent or app that will use it.'
      }
    >
      {created ? (
        <Stack>
          <div className="flex items-center gap-2">
            <Code>{created}</Code>
            <CopyButton value={created} label="Copy key" />
          </div>
          <Instructions title="Connect over MCP">
            {`URL: ${origin}/mcp\nHeader: Authorization: Bearer ${created}`}
          </Instructions>
          <Instructions title="Call the REST API">
            {`curl ${origin}/v1/me \\\n  -H "Authorization: Bearer ${created}"`}
          </Instructions>
          <Button onClick={() => onOpenChange(false)}>Done</Button>
        </Stack>
      ) : (
        <form onSubmit={(e) => void submit(e)}>
          <Stack>
            <Label htmlFor="key-name">
              Name
              <Input
                id="key-name"
                name="name"
                required
                maxLength={200}
                autoFocus
                placeholder="Sales agent"
              />
            </Label>
            <Segmented
              label="What it can do"
              value={access}
              options={KEY_ACCESS_OPTIONS}
              onChange={setAccess}
            />
            <Checkbox
              checked={worksForMe}
              onChange={(e) => setWorksForMe(e.target.checked)}
              label="This agent works for me"
              description="It can read and write your personal memory here, which only you and your agents see. Leave it off for a key a team or a service shares."
            />
            {error ? <Notice error>{error}</Notice> : null}
            <Button type="submit" variant="primary">
              Create key
            </Button>
          </Stack>
        </form>
      )}
    </Dialog>
  );
}

function Instructions({ title, children }: { title: string; children: string }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2 text-sm font-medium">
        {title}
        <CopyButton value={children} label={`Copy: ${title}`} />
      </div>
      <pre className="overflow-x-auto rounded-md bg-muted p-2 font-mono text-xs">{children}</pre>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Workspace
// ---------------------------------------------------------------------------

function WorkspacePreferences({ state }: { state: AccountState }) {
  const { session } = useWorkspace();
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  usePageShortcuts(
    saving
      ? undefined
      : { label: 'Workspace settings', entries: [['Save workspace name', SAVE_SHORTCUT]] },
  );
  const canDelete = !!state.organization.role && isOrganizationManager(state.organization.role);
  async function rename(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (saving) return;
    const name = (e.currentTarget.elements.namedItem('name') as HTMLInputElement).value.trim();
    setError('');
    setSaving(true);
    try {
      await accountApi.renameWorkspace(state.workspace.id, name);
      // The name is in the sidebar and the switcher; a reload shows it everywhere.
      window.location.reload();
    } catch (e) {
      setError((e as Error).message);
      setSaving(false);
    }
  }
  return (
    <>
      <SettingsSection
        title="Workspace name"
        description="Renaming keeps the workspace address, so links and agents keep working."
      >
        <form onSubmit={(e) => void rename(e)} onKeyDown={(event) => submitOnShortcut(event, 's')}>
          <Stack>
            <div className="flex w-full max-w-md items-center gap-2">
              <Input
                name="name"
                aria-label="Workspace name"
                required
                maxLength={200}
                defaultValue={state.workspace.name}
              />
              <Button type="submit" disabled={saving} shortcut={saving ? null : SAVE_SHORTCUT}>
                Save
              </Button>
            </div>
            {error ? <Notice error>{error}</Notice> : null}
          </Stack>
        </form>
      </SettingsSection>
      {session.jobsAvailable || session.routinesAvailable ? (
        <SettingsSection title="Time zone">
          <TimeZoneSetting />
        </SettingsSection>
      ) : null}
      <SettingsSection title="Extension AI">
        <ExtensionAiSetting />
      </SettingsSection>
      {canDelete ? <DeleteWorkspace state={state} /> : null}
    </>
  );
}

/**
 * Deleting a workspace (4.5): for organization owners and admins, who type
 * its name to confirm. It is gone at once and removed for good 7 days later.
 */
function DeleteWorkspace({ state }: { state: AccountState }) {
  const [open, setOpen] = useState(false),
    [typed, setTyped] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const name = state.workspace.name;
  const matches = typed.trim() === name.trim();
  async function remove() {
    setBusy(true);
    setError('');
    try {
      await accountApi.deleteWorkspace(state.workspace.id, typed);
      // Starts the app again outside this workspace, which no longer exists.
      window.location.assign('/app/');
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }
  return (
    <SettingsSection
      title="Delete workspace"
      description="Remove access for everyone. An operator can restore the workspace within 7 days."
      actions={
        <ActionGroup>
          <Button
            variant="ghost"
            className="text-destructive hover:text-destructive"
            onClick={() => setOpen(true)}
          >
            Delete workspace
          </Button>
        </ActionGroup>
      }
    >
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) {
            setTyped('');
            setError('');
          }
        }}
        title={`Delete ${name}?`}
        description="Everyone loses access immediately, including API keys and connected apps. An operator can restore the workspace within 7 days. After that, its data is permanently deleted."
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (matches) void remove();
          }}
        >
          <Stack>
            <Label htmlFor="delete-workspace-name">
              Type the workspace's name to confirm
              <Input
                id="delete-workspace-name"
                autoComplete="off"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                placeholder={name}
              />
            </Label>
            {error ? <Notice error>{error}</Notice> : null}
            <ActionGroup>
              <Button type="submit" variant="destructive" disabled={!matches || busy}>
                Delete workspace
              </Button>
            </ActionGroup>
          </Stack>
        </form>
      </Dialog>
    </SettingsSection>
  );
}

// ---------------------------------------------------------------------------
// Organization
// ---------------------------------------------------------------------------

function OrganizationTab({ state }: { state: AccountState }) {
  const client = useQueryClient();
  const key = ['account', 'organization', state.organization.id];
  const details = useQuery({
    queryKey: key,
    queryFn: () => accountApi.organization(state.organization.id),
  });
  const [error, setError] = useState(''),
    [inviting, setInviting] = useState(false),
    [removing, setRemoving] = useState<{ userId: string; name: string } | null>(null);
  const refresh = () => client.invalidateQueries({ queryKey: key });
  const owner = state.organization.role === 'owner';
  const rename = useMutation({
    mutationFn: (name: string) => accountApi.renameOrganization(state.organization.id, name),
    onError: (error) => setError(error.message),
    onSuccess: refresh,
  });
  usePageShortcuts(
    owner && details.data && !rename.isPending
      ? { label: 'Organization settings', entries: [['Save organization name', SAVE_SHORTCUT]] }
      : undefined,
  );
  if (!details.data)
    return failedToLoad(details) ? (
      <QueryError
        error={details.error}
        title="Couldn’t load workspace settings"
        retry={() => void details.refetch()}
        retrying={details.isFetching}
      />
    ) : (
      <Notice>Loading the organization…</Notice>
    );
  const org = details.data;
  const run = (action: Promise<unknown>) =>
    void action.then(refresh, (e: Error) => setError(e.message));
  return (
    <Stack>
      {error ? (
        <Notice error onDismiss={() => setError('')}>
          {error}
        </Notice>
      ) : null}
      <SettingsSection title="Organization name">
        {owner ? (
          <form
            className="flex w-full max-w-md items-center gap-2"
            onKeyDown={(event) => submitOnShortcut(event, 's')}
            onSubmit={(e) => {
              e.preventDefault();
              if (rename.isPending) return;
              const name = (e.currentTarget.elements.namedItem('name') as HTMLInputElement).value;
              rename.mutate(name);
            }}
          >
            <Input name="name" aria-label="Organization name" required defaultValue={org.name} />
            <Button
              type="submit"
              disabled={rename.isPending}
              shortcut={rename.isPending ? null : SAVE_SHORTCUT}
            >
              Save
            </Button>
          </form>
        ) : (
          <p className="text-sm">{org.name}</p>
        )}
      </SettingsSection>
      <SettingsSection
        title="People"
        actions={
          <Button variant="primary" onClick={() => setInviting(true)}>
            Invite
          </Button>
        }
      >
        <Table
          label="Organization people"
          headers={[{ label: 'Person' }, { label: 'Role' }, { label: 'Workspaces' }, { label: '' }]}
        >
          {org.members.map((m) => {
            const you = m.userId === state.account.user.id;
            // Owners manage owners; owners and admins manage everyone else.
            const manageable = !you && (owner || m.role !== 'owner');
            return (
              <Tr key={m.userId}>
                <Td first>
                  <span className="block">
                    {m.name}
                    {you ? <span className="text-muted-foreground"> (you)</span> : null}
                  </span>
                  <span className="block text-xs font-normal text-muted-foreground">{m.email}</span>
                </Td>
                <Td>
                  {manageable ? (
                    <SelectMenu
                      label={`Organization role for ${m.name}`}
                      size="small"
                      options={organizationRoleOptions(owner)}
                      value={m.role}
                      onChange={(role) =>
                        run(
                          accountApi.setOrganizationRole(
                            org.id,
                            m.userId,
                            role as OrganizationRole,
                          ),
                        )
                      }
                    />
                  ) : (
                    <span title={ORGANIZATION_ROLE_DESCRIPTIONS[m.role]}>{capital(m.role)}</span>
                  )}
                </Td>
                <Td>
                  {m.role === 'member'
                    ? m.workspaces.map((w) => `${w.name} (${w.role})`).join(', ') || 'None yet'
                    : 'All, as admin'}
                </Td>
                <Td>
                  {manageable ? (
                    <Button
                      size="small"
                      variant="ghost"
                      onClick={() => setRemoving({ userId: m.userId, name: m.name })}
                    >
                      Remove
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
      <SettingsSection title="Workspaces">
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
                {w.name}
              </a>
              <span className="text-muted-foreground">
                {w.members} assigned {w.members === 1 ? 'member' : 'members'}
              </span>
            </li>
          ))}
        </ul>
      </SettingsSection>
      <Dialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={`Remove ${removing?.name ?? ''} from ${org.name}?`}
        description="This ends their role in every workspace at their next request. Agent keys they created keep working, and their past changes keep their name."
      >
        <Button
          variant="destructive"
          onClick={() => {
            if (removing) run(accountApi.removeFromOrganization(org.id, removing.userId));
            setRemoving(null);
          }}
        >
          Remove
        </Button>
      </Dialog>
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
  const [error, setError] = useState('');
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const values = new FormData(e.currentTarget);
    const name = String(values.get('name') ?? '').trim();
    const template = String(values.get('template') ?? '') || undefined;
    try {
      const workspace = await accountApi.createWorkspace({ name, organizationId, template });
      window.location.assign(workspaceHref(workspace.slug));
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="New workspace">
      <form onSubmit={(e) => void submit(e)}>
        <Stack>
          <Label htmlFor="new-workspace-name">
            Name
            <Input id="new-workspace-name" name="name" required maxLength={200} autoFocus />
          </Label>
          <WorkspaceTemplateField />
          {error ? <Notice error>{error}</Notice> : null}
          <Button type="submit" variant="primary">
            Create workspace
          </Button>
        </Stack>
      </form>
    </Dialog>
  );
}
