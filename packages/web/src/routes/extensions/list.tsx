import { Trans, useLingui } from '@lingui/react/macro';
import { WHATSAPP_REGISTRATION_ID } from '@retainer/shared';
import { Link } from '@tanstack/react-router';
import { ArrowUpRight } from 'lucide-react';
import { type ReactNode, useEffect } from 'react';
import { SettingsFrame, useSettingsNavigation } from '../../accounts/settings-navigation.js';
import { canMutate, useWorkspace } from '../../api/client.js';
import {
  Badge,
  Button,
  Empty,
  Loading,
  Muted,
  Notice,
  Row,
  Section,
  Stack,
} from '../../ui/index.js';
import { QueryError } from '../state.js';
import { ExtensionIcon, extensionName } from './branding.js';
import { navigation } from './connect-return.js';
import { BindingDecisions } from './decisions.js';
import { installedRelease, sharingNote, status, useExtensions } from './model.js';

/**
 * Extensions: the ones this workspace has installed, each opening its own
 * page, then the ones the server offers that are not installed yet.
 */
export function ExtensionsPage() {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const { tabs } = useSettingsNavigation();
  const { data, error, retry, fetching, verified } = useExtensions();
  const admin = canMutate(session, 'admin');
  const returningFromWhatsApp =
    new URLSearchParams(window.location.search).get('whatsapp') === 'refresh';
  const whatsAppInstallation = data?.installed.find(
    (item) => item.registrationId === WHATSAPP_REGISTRATION_ID && item.state !== 'uninstalled',
  );
  const canReturnToWhatsApp =
    verified && !!data && (!!whatsAppInstallation || data.newest.has(WHATSAPP_REGISTRATION_ID));
  useEffect(() => {
    if (!returningFromWhatsApp || !canReturnToWhatsApp) return;
    const listPath = window.location.pathname.replace(/\/$/, '');
    const destination = whatsAppInstallation
      ? encodeURIComponent(whatsAppInstallation.id)
      : `new/${WHATSAPP_REGISTRATION_ID}`;
    // Keep the verification cue and discard the provider's untrusted parameters.
    navigation.replace(`${listPath}/${destination}?whatsapp=refresh`);
  }, [returningFromWhatsApp, canReturnToWhatsApp, whatsAppInstallation]);
  const page = (children: React.ReactNode) => (
    <SettingsFrame tabs={tabs} current="extensions">
      {children}
    </SettingsFrame>
  );
  const failure = error ? (
    <QueryError
      error={error}
      title={data ? t`Couldn’t refresh extensions` : t`Couldn’t load extensions`}
      stale={data ? t`Showing the last loaded catalog and installations.` : undefined}
      retry={retry}
      retrying={fetching}
    />
  ) : null;
  if (!data)
    return page(
      failure ?? (
        <Loading>
          <Trans>Loading extensions…</Trans>
        </Loading>
      ),
    );
  if (returningFromWhatsApp && canReturnToWhatsApp)
    return page(
      <Loading>
        <Trans>Opening WhatsApp…</Trans>
      </Loading>,
    );
  // Until an uninstall finishes the extension stays listed, so it cannot be set up twice.
  const installed = data.installed.filter((i) => i.state !== 'uninstalled');
  const available = [...data.newest.values()].filter(
    (release) => !installed.some((i) => i.registrationId === release.manifest.universalId),
  );
  if (!installed.length && !available.length)
    return page(
      failure ?? (
        <Empty
          title={t`No extensions available`}
          description={t`Your operator has not made any extensions available on this server.`}
        />
      ),
    );
  return page(
    <Stack>
      {failure}
      {installed.length ? (
        <Section title={t`Installed`}>
          <ul className="grid gap-3 sm:grid-cols-2">
            {installed.map((installation) => {
              const release = installedRelease(data.releases, installation);
              const upgrade = installation.availableUpgrade;
              const { label, tone } = status(installation, i18n);
              return (
                <li
                  key={installation.id}
                  className="flex min-w-0 flex-col rounded-lg border border-border bg-card"
                >
                  <Link
                    to="/extensions/$id"
                    params={{ id: installation.id }}
                    className="group flex flex-1 flex-col gap-3 rounded-lg p-4 hover:bg-muted/30 focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <CatalogIdentity
                      registration={installation.registrationId}
                      name={extensionName(
                        installation.registrationId,
                        release?.manifest.name ?? t`Unavailable extension`,
                      )}
                      version={installation.version}
                      description={release?.manifest.description}
                      trailing={
                        <ArrowUpRight
                          aria-hidden
                          size={16}
                          className="ms-auto shrink-0 text-muted-foreground group-hover:text-accent"
                        />
                      }
                    />
                    <Row>
                      <Badge quiet={tone === 'success'} tone={tone}>
                        {label}
                      </Badge>
                      {upgrade ? (
                        <Badge>
                          {upgrade.reason === 'ai_review_required'
                            ? t`Update needs review`
                            : upgrade.reason === 'input_required'
                              ? t`Needs input`
                              : t`Update paused`}
                        </Badge>
                      ) : null}
                      {installation.versionChangedAt &&
                      Date.now() - Date.parse(installation.versionChangedAt) < 86_400_000 ? (
                        <Badge>
                          <Trans>Updated to</Trans> {installation.version}
                        </Badge>
                      ) : null}
                      {installation.waiting?.length ? (
                        <Badge>
                          {installation.waiting.map((item) => item.label).join(', ')}{' '}
                          <Trans>waiting</Trans>
                        </Badge>
                      ) : null}
                    </Row>
                  </Link>
                  {admin &&
                  verified &&
                  release &&
                  installation.state === 'active' &&
                  installation.waiting?.length ? (
                    <div className="border-t border-border p-4">
                      <BindingDecisions installation={installation} release={release} waitingOnly />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </Section>
      ) : null}
      {available.length ? (
        <Section title={t`Available`}>
          <ul className="grid gap-3 sm:grid-cols-2">
            {available.map(({ manifest }) => {
              const registrationId = manifest.universalId;
              const name = extensionName(registrationId, manifest.name);
              const sharing = sharingNote(manifest, name, i18n);
              return (
                <li
                  key={registrationId}
                  className="flex min-w-0 flex-col rounded-lg border border-border bg-card"
                >
                  <div className="flex flex-1 flex-col gap-3 p-4">
                    <CatalogIdentity
                      registration={registrationId}
                      name={name}
                      version={manifest.version}
                      description={manifest.description}
                    />
                    {sharing ? <Notice announce={false}>{sharing}</Notice> : null}
                  </div>
                  {admin && (registrationId !== WHATSAPP_REGISTRATION_ID || session.person) ? (
                    <div className="flex justify-end border-t border-border bg-muted/30 px-4 py-2">
                      <Button size="small" className="min-h-11 sm:min-h-8" asChild>
                        <Link
                          to="/extensions/new/$registration"
                          params={{ registration: registrationId }}
                          aria-label={t`Set up ${name}`}
                        >
                          <Trans>Set up</Trans>
                        </Link>
                      </Button>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </Section>
      ) : null}
      {available.length && !admin ? (
        <Muted>
          <Trans>A workspace admin can set up these extensions.</Trans>
        </Muted>
      ) : null}
    </Stack>,
  );
}

function CatalogIdentity({
  registration,
  name,
  version,
  description,
  trailing,
}: {
  registration: string;
  name: string;
  version: string;
  description?: string | undefined;
  trailing?: ReactNode;
}) {
  return (
    <>
      <div className="flex items-start gap-3">
        <div className="shrink-0">
          <ExtensionIcon registrationId={registration} />
        </div>
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <div className="font-semibold">{name}</div>
          <Muted small>
            <Trans>Version</Trans> {version}
          </Muted>
        </div>
        {trailing}
      </div>
      {description ? (
        <p className="text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
          {description}
        </p>
      ) : null}
    </>
  );
}
