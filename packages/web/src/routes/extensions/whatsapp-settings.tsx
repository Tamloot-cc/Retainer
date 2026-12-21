import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { WHATSAPP_REGISTRATION_ID } from '@retainer/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Button, Loading, Muted, Notice, Row, Section, Stack } from '../../ui/index.js';
import { operationFailure } from '../automations/failure.js';
import { QueryError } from '../state.js';
import { ExtensionIcon } from './branding.js';

import { navigation } from './connect-return.js';
import { queryKey as extensionsQueryKey } from './model.js';
import { ExtensionCard } from './surface.js';

const syncIssueText = {
  coverage: msg`Kapso could not confirm full live message coverage.`,
  stalled: msg`Live sync is stalled at its saved checkpoint.`,
  subscription: msg`Kapso sent an unexpected webhook payload. Check the subscription configuration.`,
};

export function WhatsAppSettings({ review }: { review?: ReactNode }) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const queryClient = useQueryClient();
  const queryKey = [session.workspace.id, 'whatsapp'];
  const admin = canMutate(session, 'admin') && session.person;
  const settings = useQuery({
    queryKey,
    queryFn: ({ signal }) => api.whatsApp(signal),
    enabled: session.actor.type === 'user' && session.person,
    refetchInterval: 15_000,
    retry: false,
  });
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageDescriptor>();
  const state = settings.data?.connection?.state;

  async function act(action: () => Promise<unknown>) {
    setBusy(true);
    setError(undefined);
    try {
      await action();
    } catch (error) {
      setError(operationFailure(error));
    } finally {
      await queryClient.invalidateQueries({ queryKey });
      setBusy(false);
    }
  }

  useEffect(() => {
    if (
      !admin ||
      !settings.data?.available ||
      !['setup', 'binding', 'attention'].includes(state ?? '')
    )
      return;
    const url = new URL(window.location.href);
    if (url.searchParams.get('whatsapp') !== 'refresh') return;
    for (const parameter of [
      'whatsapp',
      'setup_link_id',
      'status',
      'phone_number_id',
      'business_account_id',
      'whatsapp_config_id',
      'provisioned_phone_number_id',
      'display_phone_number',
      'error_code',
    ]) {
      url.searchParams.delete(parameter);
    }
    window.history.replaceState(window.history.state, '', url);
    void api
      .whatsAppVerify()
      .catch((error: Error) => setError(operationFailure(error)))
      .finally(() =>
        queryClient.invalidateQueries({ queryKey: [session.workspace.id, 'whatsapp'] }),
      );
  }, [admin, settings.data?.available, state, queryClient, session.workspace.id]);

  if (review && settings.error)
    return (
      <QueryError
        error={settings.error}
        title={t`Couldn’t load WhatsApp settings`}
        retry={() => void settings.refetch()}
        retrying={settings.isFetching}
      />
    );
  if (review && settings.isPending)
    return (
      <Loading>
        <Trans>Loading WhatsApp setup…</Trans>
      </Loading>
    );
  if (!settings.data?.available && !settings.data?.connection)
    return review ? (
      <Notice>
        <Trans>WhatsApp setup is currently unavailable.</Trans>
      </Notice>
    ) : null;
  if (review && state === 'verified') return review;
  const connection = settings.data.connection;
  const ready = !connection || state === 'expired';
  const labels = {
    setup: t`Waiting for signup`,
    paused: t`Sync paused`,
    verified: t`Number verified`,
    binding: t`Finishing setup`,
    active: t`Connected`,
    attention: t`Needs attention`,
    cleanup: t`Disconnected · provider cleanup pending`,
    expired: t`Signup expired or failed`,
  };
  const Frame = review ? WhatsAppSetupCard : Section;
  return (
    <Frame title={review ? t`Connect your business number` : t`WhatsApp`}>
      <Stack>
        {connection ? (
          <p role="status">
            {labels[connection.state]} {connection.business}
          </p>
        ) : null}
        {connection?.history === 'unavailable' ? (
          <Muted>
            <Trans>Earlier chat history won't be imported. Only new messages sync.</Trans>
          </Muted>
        ) : null}
        {connection?.syncIssue ? (
          <Notice>{i18n._(syncIssueText[connection.syncIssue])}</Notice>
        ) : null}
        {settings.data.bindingError ? (
          <Notice error>
            <Trans>
              Restore the Person phone field and the Conversation Message medium to connect
              WhatsApp.
            </Trans>
          </Notice>
        ) : null}
        {error ? <Notice error>{i18n._(error)}</Notice> : null}
        {admin && ready ? (
          <form
            aria-label={t`WhatsApp setup`}
            onSubmit={(event) => {
              event.preventDefault();
              void act(async () => {
                const result = await api.whatsAppSetup();
                navigation.assign(result.url);
              });
            }}
          >
            <Stack>
              <Muted>
                <Trans>
                  Sync one-to-one text from your existing WhatsApp Business number when the customer
                  has one matching Person in this workspace. Workspace members and agents with
                  access to the conversation can read its messages. Imported conversations remain
                  after disconnect.
                </Trans>
              </Muted>
              <Muted>
                <Trans>
                  Meta unlinks companion devices during signup. Relink supported devices afterward.
                  Existing broadcast lists become read-only, and messages from some clients will
                  only appear in WhatsApp.
                </Trans>
              </Muted>
              <Muted>
                <Trans>
                  Retainer syncs new messages from the time you connect. Earlier chat history isn't
                  imported, even if you choose to share it in the WhatsApp Business app.
                </Trans>
              </Muted>
              <Row>
                <Button
                  type="submit"
                  disabled={busy || settings.data.bindingError || !settings.data.available}
                >
                  <Trans>Continue to WhatsApp</Trans>
                </Button>
              </Row>
            </Stack>
          </form>
        ) : null}
        {admin && connection && !ready ? (
          <>
            <Row>
              {state === 'setup' || state === 'attention' ? (
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => void act(() => api.whatsAppVerify())}
                >
                  {state === 'attention' ? t`Reverify number` : t`Check signup`}
                </Button>
              ) : null}
              {state === 'attention' ? (
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      const result = await api.whatsAppRecover();
                      navigation.assign(result.url);
                    })
                  }
                >
                  <Trans>Reauthorize in WhatsApp</Trans>
                </Button>
              ) : null}
              {state === 'active' ? (
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => void act(() => api.whatsAppReplies(!connection.replies))}
                >
                  {connection.replies ? t`Disable replies` : t`Enable replies`}
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  state === 'cleanup' ? void act(() => api.whatsAppDisconnect()) : setConfirm(true)
                }
              >
                {state === 'cleanup'
                  ? t`Retry provider cleanup`
                  : state === 'setup' || state === 'verified'
                    ? t`Cancel signup`
                    : t`Disconnect`}
              </Button>
            </Row>
            {confirm ? (
              <Stack>
                <p>
                  <Trans>
                    Disconnecting stops imports and replies. Saved conversations keep their existing
                    access and deletion controls.
                  </Trans>
                </p>
                <Row>
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void act(async () => {
                        await api.whatsAppDisconnect();
                        await queryClient.invalidateQueries({ queryKey: extensionsQueryKey });
                        setConfirm(false);
                      })
                    }
                  >
                    <Trans>Confirm disconnect</Trans>
                  </Button>
                  <Button type="button" variant="outline" onClick={() => setConfirm(false)}>
                    <Trans>Keep connection</Trans>
                  </Button>
                </Row>
              </Stack>
            ) : null}
          </>
        ) : null}
      </Stack>
    </Frame>
  );
}

function WhatsAppSetupCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <ExtensionCard
      title={title}
      leading={<ExtensionIcon registrationId={WHATSAPP_REGISTRATION_ID} />}
    >
      {children}
    </ExtensionCard>
  );
}
