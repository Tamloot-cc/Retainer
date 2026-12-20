import { isOrganizationManager } from '@retainer/shared';
import { useQuery } from '@tanstack/react-query';
import { useLocation, useNavigate } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { account as accountApi } from '../api/account.js';
import { api, useWorkspace } from '../api/client.js';
import { useSimple } from '../routes/developer.js';
import { Page, Tabs } from '../ui/index.js';
import { useAccount } from './context.js';

const configurationTabs = [
  { value: 'schema', label: 'Schema', hint: 'Record types, fields and structure changes' },
  { value: 'extensions', label: 'Extensions', hint: 'Installed extensions and available services' },
] as const;

export function useSettingsNavigation() {
  const state = useAccount();
  const simpleLevel = useSimple();
  const { schema } = useWorkspace();
  const simple = simpleLevel && schema.workspace.initialized !== false;
  const admin = state?.workspace.role === 'admin';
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
  const whatsappStatus = whatsapp.data?.available ? whatsapp.data : undefined;
  const tabs: { value: string; label: string; hint?: string }[] = [
    {
      value: 'workspace',
      label: 'Workspace',
      hint:
        !state || state.staff || admin
          ? 'Workspace preferences and administration'
          : 'Who has access to this workspace, and their roles',
    },
  ];
  if (state && !state.staff) {
    tabs.push({
      value: 'memory',
      label: 'Memory',
      hint: 'What agents remember about this workspace and about you',
    });
    if (admin || whatsappStatus)
      tabs.push({
        value: 'connections',
        label: 'Connections',
        hint: !admin
          ? 'Chat privately with your workspace agent on WhatsApp'
          : simple
            ? 'WhatsApp and connected apps'
            : `${whatsappStatus ? 'WhatsApp, ' : ''}API keys and connected apps`,
      });
    if (admin)
      tabs.push({
        value: 'recording',
        label: 'Recording',
        hint: 'Recording meetings, and how long their audio is kept',
      });
  }
  tabs.push(...configurationTabs);
  // A one-person organization with a single workspace needs no separate tab.
  if (
    state &&
    !state.staff &&
    organization.data &&
    (organization.data.members.length > 1 || organization.data.workspaces.length > 1)
  ) {
    tabs.push({
      value: 'organization',
      label: 'Organization',
      hint: 'Everyone in the organization, invitations and workspaces',
    });
  }
  const visibleTabs = simple
    ? tabs.filter((tab) => !['memory', 'recording', 'schema', 'extensions'].includes(tab.value))
    : tabs;
  return { state, admin, whatsappStatus, tabs: visibleTabs, allowedTabs: tabs };
}

export function SettingsFrame({
  tabs,
  current,
  actions,
  children,
}: {
  tabs: ReturnType<typeof useSettingsNavigation>['tabs'];
  current: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const navigate = useNavigate();
  const focus = useLocation({ select: (location) => location.state.focusNavigation });
  const { session } = useWorkspace();
  return (
    <Page
      titleInHeader
      title={
        <>
          Settings
          <span
            aria-hidden
            className="ms-2 hidden text-sm font-normal text-muted-foreground sm:inline"
          >
            {session.workspace.name}
          </span>
        </>
      }
      actions={actions}
    >
      <Tabs
        items={tabs}
        value={current}
        onChange={(value) => {
          if (value === current) return;
          const state = { focusNavigation: value };
          if (value === 'schema') void navigate({ to: '/schema', state });
          else if (value === 'extensions') void navigate({ to: '/extensions', state });
          else
            void navigate({
              to: '/settings',
              state,
              search: { tab: value === 'workspace' ? undefined : value },
            });
        }}
        label="Settings sections"
        focusCurrent={focus === current}
        sticky
        wrap
      />
      {children}
    </Page>
  );
}
