import { Trans, useLingui } from '@lingui/react/macro';
import { isOrganizationManager } from '@retainer/shared';
import { useQuery } from '@tanstack/react-query';
import { useLocation, useNavigate } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { account as accountApi } from '../api/account.js';
import { api, useWorkspace } from '../api/client.js';
import { readWithStaleData } from '../api/read-errors.js';
import { useUiLanguage } from '../locales/context.js';
import { useSimple } from '../routes/developer.js';
import { useView } from '../routes/state.js';
import { Page, Tabs } from '../ui/index.js';
import { useAccount } from './context.js';

export function useSettingsNavigation() {
  const { t } = useLingui();
  const { preview } = useUiLanguage();
  const state = useAccount();
  const requested = useView().search.tab;
  const simpleLevel = useSimple();
  const { schema } = useWorkspace();
  const simple = simpleLevel && schema.workspace.initialized !== false;
  const admin = state?.workspace.role === 'admin';
  const managesOrganization =
    !!state?.organization.role && isOrganizationManager(state.organization.role);
  const organization = useQuery({
    queryKey: ['account', 'organization', state?.organization.id],
    queryFn: (context) => {
      const read = () => accountApi.organization(state?.organization.id ?? '');
      return preview ? readWithStaleData(context, read) : read();
    },
    enabled: managesOrganization,
  });
  const whatsapp = useQuery({
    queryKey: ['agent-whatsapp', state?.workspace.id],
    queryFn: (context) => {
      const read = () => api.agentWhatsApp(context.signal);
      return preview ? readWithStaleData(context, read) : read();
    },
    enabled: !!state && !state.staff,
  });
  const whatsappStatus = whatsapp.data?.available ? whatsapp.data : undefined;
  const tabs: { value: string; label: string; hint?: string }[] = [
    {
      value: 'workspace',
      label: t`Workspace`,
      hint:
        !state || state.staff || admin
          ? t`Workspace preferences and administration`
          : t`Who has access to this workspace, and their roles`,
    },
  ];
  if (state && !state.staff) {
    tabs.push({
      value: 'memory',
      label: t`Memory`,
      hint: t`What agents remember about this workspace and about you`,
    });
    if (admin || whatsappStatus || (preview && whatsapp.isError))
      tabs.push({
        value: 'connections',
        label: t`Connections`,
        hint: !admin
          ? t`Chat privately with your workspace agent on WhatsApp`
          : simple
            ? t`WhatsApp and connected apps`
            : whatsappStatus
              ? t`WhatsApp, API keys and connected apps`
              : t`API keys and connected apps`,
      });
    if (admin)
      tabs.push({
        value: 'recording',
        label: t`Recording`,
        hint: t`Recording meetings, and how long their audio is kept`,
      });
  }
  tabs.push(
    { value: 'schema', label: t`Schema`, hint: t`Record types, fields and structure changes` },
    {
      value: 'extensions',
      label: t`Extensions`,
      hint: t`Installed extensions and available services`,
    },
  );
  // A one-person organization with a single workspace needs no separate tab.
  if (
    state &&
    !state.staff &&
    managesOrganization &&
    ((organization.data &&
      (organization.data.members.length > 1 || organization.data.workspaces.length > 1)) ||
      (preview &&
        (organization.isError || (requested === 'organization' && organization.isPending))))
  ) {
    tabs.push({
      value: 'organization',
      label: t`Organization`,
      hint: t`Everyone in the organization, invitations and workspaces`,
    });
  }
  const visibleTabs = simple
    ? tabs.filter((tab) => !['memory', 'recording', 'schema', 'extensions'].includes(tab.value))
    : tabs;
  return { state, admin, whatsappStatus, whatsapp, tabs: visibleTabs, allowedTabs: tabs };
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
  const { t } = useLingui();
  const { preview } = useUiLanguage();
  const navigate = useNavigate();
  const focus = useLocation({ select: (location) => location.state.focusNavigation });
  const { session } = useWorkspace();
  return (
    <Page
      titleInHeader
      title={
        <>
          <Trans>Settings</Trans>
          <span
            aria-hidden
            className="ms-2 hidden text-sm font-normal text-muted-foreground sm:inline"
          >
            <bdi dir="auto">{session.workspace.name}</bdi>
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
        label={t`Settings sections`}
        hintLabel={
          preview ? t`About ${tabs.find((tab) => tab.value === current)?.label ?? ''}` : undefined
        }
        focusCurrent={focus === current}
        sticky
        wrap
      />
      {children}
    </Page>
  );
}
