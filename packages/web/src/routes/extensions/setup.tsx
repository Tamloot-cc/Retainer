import {
  type ExtensionBindingChoices,
  type ExtensionInstallInput,
  MODEL_USE_NOTICE,
  releaseUses,
  usesAi,
} from '@retainer/extension';
import { WHATSAPP_REGISTRATION_ID } from '@retainer/shared';
import { skipToken, useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { isTransientReadError } from '../../api/read-errors.js';
import { Button, Checkbox, Empty, Loading, Notice, Page, Row, Stack } from '../../ui/index.js';
import { QueryError } from '../state.js';
import { BindingFields, displayedChoices } from './bindings.js';
import { ExtensionIcon, extensionName } from './branding.js';
import { BindingDecisions } from './decisions.js';
import {
  detailKey,
  type Installation,
  initialSettings,
  installedRelease,
  type Release,
  upgradeRelease,
  useExtensionAi,
  useExtensions,
  useRefreshExtensions,
} from './model.js';
import { SettingFields } from './setting-fields.js';
import { WhatsAppSettings } from './whatsapp-settings.js';

/** What the flow does: a first install (or a reinstall), or a change to an installed extension. */
type SetupMode = 'install' | 'upgrade' | 'reconnect' | 'bindings';
const TITLES: Record<SetupMode, (name: string) => string> = {
  install: (name) => `Install ${name}`,
  upgrade: (name) => `Update ${name}`,
  reconnect: (name) => `Reconnect ${name}`,
  bindings: (name) => `${name} destinations`,
};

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
  const { schema } = useWorkspace();
  const manifest = release.manifest;
  const [values, setValues] = useState(() => initialSettings(release, installation));
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [bound, setBound] = useState<ExtensionBindingChoices>(retainedChoices ?? {});
  const [replaceSourceAccount, setReplace] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const needsAi = mode === 'install' && usesAi(releaseUses(manifest));
  const consent = useExtensionAi(needsAi);
  // Asked once per workspace: only while nobody has answered yet.
  const askConsent = needsAi && consent.data?.enabled === null;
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
        ...(askConsent ? { aiConsent: enabled } : {}),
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
      <Stack>
        <p>{manifest.description}</p>
        {mode === 'install' ? (
          <p>This extension can access data throughout this workspace.</p>
        ) : null}
        <SettingFields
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
          onChange={(key, value) => setValues({ ...values, [key]: value })}
          onSecret={(key, value) => setSecrets({ ...secrets, [key]: value })}
        />
        {mode === 'reconnect' && manifest.source ? (
          <Checkbox
            checked={replaceSourceAccount}
            onChange={(event) => setReplace(event.target.checked)}
            label="Use a different provider account"
          />
        ) : null}
        {askConsent ? (
          <Checkbox
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
            label={MODEL_USE_NOTICE}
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
        {save.error || consent.error ? (
          <Notice error>{(save.error ?? consent.error)?.message}</Notice>
        ) : null}
        <Row>
          <Button
            variant="primary"
            disabled={availabilityBlocked || save.isPending || (needsAi && !consent.data)}
            type="submit"
          >
            {mode === 'install' ? 'Install' : mode === 'upgrade' ? 'Apply update' : 'Reconnect'}
          </Button>
          <Button type="button" onClick={onCancel}>
            Cancel
          </Button>
        </Row>
      </Stack>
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
  return (
    <Page
      eyebrow="Extensions"
      eyebrowLink={{ to: '/extensions' }}
      title={title}
      avatar={
        installation ? <ExtensionIcon registrationId={installation.registrationId} /> : undefined
      }
      actions={
        <Button variant="ghost" size="small" asChild>
          {installation ? (
            <Link to="/extensions/$id" params={{ id: installation.id }}>
              Back to extension
            </Link>
          ) : (
            <Link to="/extensions">All extensions</Link>
          )}
        </Button>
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
      title="Couldn’t verify extension availability"
      retry={retry}
      retrying={fetching}
    />
  ) : null;
  if (
    error &&
    (!data || !checked || !isTransientReadError(error) || registration === WHATSAPP_REGISTRATION_ID)
  )
    return <SetupPage title="Set up an extension">{failure}</SetupPage>;
  if (!data || !checked)
    return (
      <SetupPage title="Set up an extension">
        <Loading>Checking extension availability…</Loading>
      </SetupPage>
    );
  const release = data.newest.get(registration);
  if (!release)
    return (
      <SetupPage title="Set up an extension">
        <Empty
          title="Extension not found"
          description="This server does not offer this extension."
        />
      </SetupPage>
    );
  const name = extensionName(release.manifest.universalId, release.manifest.name);
  if (!canMutate(session, 'admin'))
    return (
      <SetupPage title={TITLES.install(name)}>
        <Notice>A workspace admin can set up this extension.</Notice>
      </SetupPage>
    );
  if (existing && existing.state !== 'uninstalled')
    return (
      <SetupPage title={TITLES.install(name)}>
        <Notice>
          <Row>
            {name} is already installed.
            <Link to="/extensions/$id" params={{ id: existing.id }} className="underline">
              Open it
            </Link>
          </Row>
        </Notice>
      </SetupPage>
    );
  if (existing && !retained.data)
    return (
      <SetupPage title={TITLES.install(name)}>
        {retained.error ? (
          <QueryError
            error={retained.error}
            title="Couldn’t load saved destinations"
            retry={() => void retained.refetch()}
            retrying={retained.isFetching}
          />
        ) : (
          <Loading>Loading destinations…</Loading>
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
    <SetupPage title={TITLES.install(name)}>
      {failure}
      {registration !== WHATSAPP_REGISTRATION_ID ? (
        setup
      ) : session.person ? (
        <WhatsAppSettings review={setup} />
      ) : (
        <Notice>Sign in as a workspace admin to set up WhatsApp.</Notice>
      )}
    </SetupPage>
  );
}

function ChangePage({ mode }: { mode: Exclude<SetupMode, 'install'> }) {
  const { id } = useParams({ strict: false }) as { id: string };
  const navigate = useNavigate();
  const { session } = useWorkspace();
  const { data, error, retry, fetching, verified, scope } = useExtensions();
  const refresh = useRefreshExtensions();
  const detail = useQuery({
    queryKey: detailKey(id),
    queryFn: ({ signal }) => api.extension(id, signal),
    enabled: mode === 'bindings' || mode === 'upgrade',
  });
  const needsDetail = mode === 'bindings' || mode === 'upgrade';
  const checked = useVerifiedSetup(
    `${scope}:${mode}:${id}`,
    verified && (!needsDetail || detail.isSuccess),
  );
  const installation = data?.installed.find((i) => i.id === id);
  const currentRelease = installation && installedRelease(data?.releases ?? [], installation);
  const name = installation
    ? extensionName(installation.registrationId, currentRelease?.manifest.name ?? 'extension')
    : 'extension';
  const title = TITLES[mode](name);
  const fail = error ?? detail.error;
  const failure = fail ? (
    <QueryError
      error={fail}
      title="Couldn’t verify extension availability"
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
        <Loading>Loading extension…</Loading>
      </SetupPage>
    );
  const release = !installation
    ? undefined
    : mode === 'upgrade'
      ? upgradeRelease(data.releases, installation)
      : currentRelease;
  const toDetail = () => void navigate({ to: '/extensions/$id', params: { id } });
  const problem = !installation
    ? 'This extension is not installed in this workspace.'
    : !canMutate(session, 'admin')
      ? 'A workspace admin can change this extension.'
      : !release
        ? mode === 'upgrade'
          ? 'This extension is already on the newest version.'
          : 'This server no longer offers the installed version.'
        : mode === 'bindings' && !release.manifest.bindings
          ? 'This extension has no bindings to edit.'
          : null;
  if (problem || !installation || !release)
    return (
      <SetupPage title={title}>
        <Notice>{problem}</Notice>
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
