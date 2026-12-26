import type { I18n } from '@lingui/core';
import { t as translate } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  type ExtensionBindingChoices,
  type ExtensionInstallInput,
  releaseUses,
  usesAi,
} from '@retainer/extension';
import { RetainerApiError } from '@retainer/sdk';
import { WHATSAPP_REGISTRATION_ID } from '@retainer/shared';
import { skipToken, useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { isTransientReadError } from '../../api/read-errors.js';
import { Button, Checkbox, Empty, Loading, Notice, Page, Row } from '../../ui/index.js';
import { OperationFailure } from '../automations/failure.js';
import { QueryError } from '../state.js';
import { BindingFields, displayedChoices } from './bindings.js';
import { ExtensionIcon } from './branding.js';
import { BindingDecisions } from './decisions.js';
import { FixedInboxAddress, InboxAddressField, inboxAddressSetting } from './inbox-address.js';
import {
  detailKey,
  type Installation,
  initialSettings,
  installedRelease,
  modelNotice,
  type Release,
  upgradeRelease,
  useExtensions,
  useRefreshExtensions,
} from './model.js';
import { extensionName } from './names.js';
import { SettingFields } from './setting-fields.js';
import { WhatsAppSettings } from './whatsapp-settings.js';

/** What the flow does: a first install (or a reinstall), or a change to an installed extension. */
type SetupMode = 'install' | 'upgrade' | 'reconnect' | 'bindings';
const setupTitle = (mode: SetupMode, name: string, i18n: I18n) =>
  ({
    install: () => translate(i18n)`Install ${name}`,
    upgrade: () => translate(i18n)`Update ${name}`,
    reconnect: () => translate(i18n)`Reconnect ${name}`,
    bindings: () => translate(i18n)`${name} destinations`,
  })[mode]();

export function ExtensionSetup({
  release,
  installation,
  mode,
  retainedChoices,
  availabilityBlocked = false,
  onCancel,
  onDone,
}: {
  release: Release;
  installation?: Installation;
  mode: SetupMode;
  retainedChoices?: ExtensionBindingChoices;
  availabilityBlocked?: boolean;
  onCancel: () => void;
  onDone: (id: string) => void;
}) {
  const { t, i18n } = useLingui();
  const { schema } = useWorkspace();
  const manifest = release.manifest;
  const [values, setValues] = useState(() => initialSettings(release, installation));
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [bound, setBound] = useState<ExtensionBindingChoices>(retainedChoices ?? {});
  const [replaceSourceAccount, setReplace] = useState(false);
  const address = inboxAddressSetting(manifest.universalId);
  const heldAddress = address ? installation?.settings[address] : undefined;
  const asksAddress = !!address && mode !== 'upgrade';
  const aiNoticeId = useId();
  const disclosesAi = (mode === 'install' || mode === 'upgrade') && usesAi(releaseUses(manifest));
  const userBindings = manifest.bindings?.filter((binding) => !binding.owned) ?? [];
  const retry = useRef<(() => Promise<Installation>) | null>(null);
  const save = useMutation({
    mutationFn: async () => {
      if (retry.current) return retry.current();
      const refs: Record<string, string> = {};
      let draft = installation?.id;
      for (const [key, value] of Object.entries(secrets)) {
        if (!value) continue;
        const staged = await api.stageExtensionSecret({
          registrationId: manifest.universalId,
          version: manifest.version,
          installationId: draft,
          name: key,
          value,
        });
        draft = staged.installationId;
        refs[key] = staged.pendingSecretId;
      }
      if (mode === 'upgrade' && installation)
        return api.upgradeExtension(installation.id, {
          releaseDigest: release.digest,
          settings: Object.fromEntries(
            Object.entries(values).filter(([key]) =>
              installation.availableUpgrade?.inputKeys?.includes(key),
            ),
          ),
          secretRefs: refs,
        });
      const input: ExtensionInstallInput = {
        registrationId: manifest.universalId,
        version: manifest.version,
        settings: values,
        secretRefs: refs,
        ...(mode === 'reconnect' && installation
          ? { reconnect: true, installationId: installation.id, replaceSourceAccount }
          : {}),
        ...(mode === 'install' && manifest.bindings?.length
          ? { bindings: displayedChoices(userBindings, schema.objects, bound) }
          : {}),
      };
      const preview = await api.previewExtension(input);
      const commit = { ...input, planDigest: preview.planDigest };
      const key = crypto.randomUUID();
      retry.current = () =>
        mode === 'reconnect' && installation
          ? api.reconnectExtension(installation.id, commit, key)
          : api.installExtension(commit, key);
      return retry.current();
    },
    onError: (error) => {
      if ('code' in error && error.code === 'stale_plan') retry.current = null;
    },
    onSuccess: (result) => onDone(result.id),
  });
  if (mode === 'bindings' && installation)
    return <BindingDecisions installation={installation} release={release} />;
  return (
    <form
      onChange={() => {
        retry.current = null;
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (!availabilityBlocked && !save.isPending) save.mutate();
      }}
    >
      <div className="flex max-w-3xl flex-col gap-5">
        <div className="flex max-w-2xl flex-col gap-1 text-sm">
          <p>{manifest.description}</p>
          {mode === 'install' ? (
            <p className="text-muted-foreground">
              <Trans>This extension can access data throughout this workspace.</Trans>
            </p>
          ) : null}
          {disclosesAi ? (
            <p id={aiNoticeId} className="text-muted-foreground">
              {modelNotice(i18n)}
            </p>
          ) : null}
        </div>
        {asksAddress ? (
          typeof heldAddress === 'string' ? (
            <FixedInboxAddress address={heldAddress} />
          ) : (
            <InboxAddressField
              onChange={(value) => {
                retry.current = null;
                setValues((current) => ({ ...current, [address]: value }));
              }}
            />
          )
        ) : null}
        <SettingFields
          omitSettings={address ? [address] : []}
          registrationId={manifest.universalId}
          release={release}
          existing={installation}
          values={values}
          secrets={secrets}
          references={{}}
          onlyKeys={
            mode === 'upgrade' ? (installation?.availableUpgrade?.inputKeys ?? []) : undefined
          }
          allowConnectionEdit={
            mode === 'reconnect' || mode === 'upgrade' || installation?.state === 'uninstalled'
          }
          allowNewCredentials={mode === 'upgrade'}
          onChange={(key, value) => setValues((current) => ({ ...current, [key]: value }))}
          onSecret={(key, value) => setSecrets({ ...secrets, [key]: value })}
        />
        {mode === 'reconnect' && manifest.source ? (
          <Checkbox
            checked={replaceSourceAccount}
            onChange={(event) => setReplace(event.target.checked)}
            label={t`Use a different provider account`}
          />
        ) : null}
        {mode === 'install' && userBindings.length ? (
          <BindingFields
            extension={extensionName(manifest.universalId, manifest.name)}
            declarations={userBindings}
            choices={bound}
            objects={schema.objects}
            issues={[]}
            onChange={(key, choice) => setBound({ ...bound, [key]: choice })}
          />
        ) : null}
        {save.error ? (
          <Notice error>
            <OperationFailure error={save.error} />
            {save.error instanceof RetainerApiError &&
            ['bindings_invalid', 'invalid_settings'].includes(save.error.code) ? (
              <details className="mt-2">
                <summary className="cursor-pointer">
                  <Trans>Technical details</Trans>
                </summary>
                <p dir="auto" className="mt-1 whitespace-pre-wrap wrap-anywhere">
                  {save.error.message}
                </p>
              </details>
            ) : null}
          </Notice>
        ) : null}
        <Row>
          <Button
            variant="primary"
            disabled={availabilityBlocked || save.isPending}
            type="submit"
            aria-describedby={disclosesAi ? aiNoticeId : undefined}
          >
            {mode === 'install' ? t`Install` : mode === 'upgrade' ? t`Apply update` : t`Reconnect`}
          </Button>
          <Button type="button" onClick={onCancel}>
            <Trans>Cancel</Trans>
          </Button>
        </Row>
      </div>
    </form>
  );
}

/** A setup page's frame: its title and a way back, around what is loaded. */
function SetupPage({
  title,
  children,
  installation,
}: {
  title: string;
  children: ReactNode;
  installation?: Installation;
}) {
  const { t } = useLingui();
  return (
    <Page
      eyebrow={t`Extensions`}
      eyebrowLink={{ to: '/extensions' }}
      title={title}
      avatar={
        installation ? <ExtensionIcon registrationId={installation.registrationId} /> : undefined
      }
      actions={
        installation ? (
          <Button variant="ghost" size="small" asChild>
            <Link to="/extensions/$id" params={{ id: installation.id }}>
              <Trans>Back to extension</Trans>
            </Link>
          </Button>
        ) : null
      }
    >
      {children}
    </Page>
  );
}

/** A verified form can keep its inputs during a transient failure on this visit. */
function useVerifiedSetup(target: string, verified: boolean) {
  const [checked, setChecked] = useState<string>();
  useEffect(() => {
    setChecked((previous) => (verified || previous === target ? target : undefined));
  }, [target, verified]);
  return verified || checked === target;
}

/** `/extensions/new/:registration`: set up the newest release of an extension. */
export function ExtensionInstallPage() {
  const { t, i18n } = useLingui();
  const { registration } = useParams({ strict: false }) as { registration: string };
  const navigate = useNavigate();
  const { session } = useWorkspace();
  const { data, error, retry, fetching, verified, scope } = useExtensions();
  const checked = useVerifiedSetup(`${scope}:${registration}`, verified);
  const refresh = useRefreshExtensions();
  const existing = data?.installed.find((i) => i.registrationId === registration);
  const retained = useQuery({
    queryKey: detailKey(existing?.id ?? ''),
    queryFn:
      existing?.state === 'uninstalled'
        ? ({ signal }) => api.extension(existing.id, signal)
        : skipToken,
  });
  const failure = error ? (
    <QueryError
      error={error}
      title={t`Couldn’t verify extension availability`}
      retry={retry}
      retrying={fetching}
    />
  ) : null;
  if (
    error &&
    (!data || !checked || !isTransientReadError(error) || registration === WHATSAPP_REGISTRATION_ID)
  )
    return <SetupPage title={t`Set up an extension`}>{failure}</SetupPage>;
  if (!data || !checked)
    return (
      <SetupPage title={t`Set up an extension`}>
        <Loading>
          <Trans>Checking extension availability…</Trans>
        </Loading>
      </SetupPage>
    );
  const release = data.newest.get(registration);
  if (!release)
    return (
      <SetupPage title={t`Set up an extension`}>
        <Empty
          title={t`Extension not found`}
          description={t`This extension isn’t available here.`}
        />
      </SetupPage>
    );
  const name = extensionName(release.manifest.universalId, release.manifest.name);
  if (!canMutate(session, 'admin'))
    return (
      <SetupPage title={setupTitle('install', name, i18n)}>
        <Notice>
          <Trans>A workspace admin can set up this extension.</Trans>
        </Notice>
      </SetupPage>
    );
  if (existing && existing.state !== 'uninstalled')
    return (
      <SetupPage title={setupTitle('install', name, i18n)}>
        <Notice>
          <Row>
            {name} <Trans>is already installed.</Trans>
            <Link to="/extensions/$id" params={{ id: existing.id }} className="underline">
              <Trans>Open it</Trans>
            </Link>
          </Row>
        </Notice>
      </SetupPage>
    );
  if (existing && !retained.data)
    return (
      <SetupPage title={setupTitle('install', name, i18n)}>
        {retained.error ? (
          <QueryError
            error={retained.error}
            title={t`Couldn’t load saved destinations`}
            retry={() => void retained.refetch()}
            retrying={retained.isFetching}
          />
        ) : (
          <Loading>
            <Trans>Loading destinations…</Trans>
          </Loading>
        )}
      </SetupPage>
    );
  const setup = (
    <ExtensionSetup
      key={release.digest}
      release={release}
      {...(existing ? { installation: existing } : {})}
      mode="install"
      retainedChoices={retained.data?.bindingChoices}
      availabilityBlocked={!!failure}
      onCancel={() => void navigate({ to: '/extensions' })}
      onDone={(id) => {
        void refresh();
        void navigate({ to: '/extensions/$id', params: { id } });
      }}
    />
  );
  return (
    <SetupPage title={setupTitle('install', name, i18n)}>
      {failure}
      {registration !== WHATSAPP_REGISTRATION_ID ? (
        setup
      ) : session.person ? (
        <WhatsAppSettings review={setup} />
      ) : (
        <Notice>
          <Trans>Sign in as a workspace admin to set up WhatsApp.</Trans>
        </Notice>
      )}
    </SetupPage>
  );
}

function ChangePage({ mode }: { mode: Exclude<SetupMode, 'install'> }) {
  const { t, i18n } = useLingui();
  const { id } = useParams({ strict: false }) as { id: string };
  const navigate = useNavigate();
  const { session } = useWorkspace();
  const { data, error, retry, fetching, verified, scope } = useExtensions();
  const refresh = useRefreshExtensions();
  const needsDetail = mode === 'bindings' || mode === 'upgrade';
  const detail = useQuery({
    queryKey: detailKey(id),
    queryFn: ({ signal }) => api.extension(id, signal),
    enabled: needsDetail,
  });
  const checked = useVerifiedSetup(
    `${scope}:${mode}:${id}`,
    verified && (!needsDetail || detail.isSuccess),
  );
  const installation = data?.installed.find((i) => i.id === id);
  const currentRelease = installation && installedRelease(data?.releases ?? [], installation);
  const name = installation
    ? extensionName(installation.registrationId, currentRelease?.manifest.name ?? t`extension`)
    : t`extension`;
  const title = setupTitle(mode, name, i18n);
  const fail = error ?? detail.error;
  const failure = fail ? (
    <QueryError
      error={fail}
      title={t`Couldn’t verify extension availability`}
      retry={() => {
        if (error) retry();
        if (detail.error) void detail.refetch();
      }}
      retrying={fetching || detail.isFetching}
    />
  ) : null;
  if (fail && (!data || !checked || !isTransientReadError(fail) || mode === 'bindings'))
    return <SetupPage title={title}>{failure}</SetupPage>;
  if (!data || !checked || (needsDetail && !detail.data))
    return (
      <SetupPage title={title}>
        <Loading>
          <Trans>Loading extension…</Trans>
        </Loading>
      </SetupPage>
    );
  const release = !installation
    ? undefined
    : mode === 'upgrade'
      ? upgradeRelease(data.releases, installation)
      : currentRelease;
  const toDetail = () => void navigate({ to: '/extensions/$id', params: { id } });
  const problem = !installation
    ? t`This extension is not installed in this workspace.`
    : !canMutate(session, 'admin')
      ? t`A workspace admin can change this extension.`
      : !release
        ? mode === 'upgrade'
          ? t`This extension is already on the newest version.`
          : t`The installed version is no longer available.`
        : mode === 'bindings' && !release.manifest.bindings
          ? t`This extension has no destinations to edit.`
          : null;
  if (problem || !installation || !release)
    return (
      <SetupPage title={title}>
        <Notice warning>{problem}</Notice>
      </SetupPage>
    );
  return (
    <SetupPage title={title} installation={installation}>
      {failure}
      <ExtensionSetup
        key={release.digest}
        release={release}
        installation={installation}
        mode={mode}
        availabilityBlocked={!!failure}
        onCancel={toDetail}
        onDone={() => {
          void refresh();
          toDetail();
        }}
      />
    </SetupPage>
  );
}
export const ExtensionUpgradePage = () => <ChangePage mode="upgrade" />;
export const ExtensionReconnectPage = () => <ChangePage mode="reconnect" />;
export const ExtensionBindingsPage = () => <ChangePage mode="bindings" />;
