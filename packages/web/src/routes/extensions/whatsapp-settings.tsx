import { WHATSAPP_REGISTRATION_ID } from '@retainer/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useId, useState } from 'react';
import { api, canMutate, useWorkspace } from '../../api/client.js';
import { Button, Loading, Muted, Notice, Radio, Row, Section, Stack } from '../../ui/index.js';
import { QueryError } from '../state.js';
import { ExtensionIcon } from './branding.js';

import { navigation } from './connect-return.js';
import { queryKey as extensionsQueryKey } from './model.js';
import { ExtensionCard } from './surface.js';

const syncIssueText = {
  coverage: 'Kapso could not confirm full live message coverage.',
  stalled: 'Live sync is stalled at its saved checkpoint.',
  subscription: 'Kapso sent an unexpected webhook payload. Check the subscription configuration.',
};

export function WhatsAppSettings({ review }: { review?: ReactNode }) {
  const { session } = useWorkspace();
  const id = useId();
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
  const [history, setHistory] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [reviewing, setReviewing] = useState(false);
  const state = settings.data?.connection?.state;

  async function act(action: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (error) {
      setError((error as Error).message);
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
      .catch((error: Error) => setError(error.message))
      .finally(() =>
        queryClient.invalidateQueries({ queryKey: [session.workspace.id, 'whatsapp'] }),
      );
  }, [admin, settings.data?.available, state, queryClient, session.workspace.id]);

  if (review && settings.error)
    return <QueryError error={settings.error} retry={() => void settings.refetch()} />;
  if (review && settings.isPending) return <Loading>Loading WhatsApp setup…</Loading>;
  if (!settings.data?.available && !settings.data?.connection)
    return review ? <Notice>WhatsApp setup is currently unavailable.</Notice> : null;
  if (reviewing && state === 'verified') return review;
  const connection = settings.data.connection;
  const ready = !connection || state === 'expired';
  const labels = {
    setup: 'Waiting for signup',
    paused: 'Sync paused',
    verified: 'Number verified',
    binding: 'Finishing setup',
    active: 'Connected',
    attention: 'Needs attention',
    cleanup: 'Disconnected · provider cleanup pending',
    expired: 'Signup expired or failed',
  };
  const Frame = review ? WhatsAppSetupCard : Section;
  return (
    <Frame title={review ? 'Connect your business number' : 'WhatsApp'}>
      <Stack>
        {connection ? (
          <p role="status">
            {labels[connection.state]} {connection.business}
          </p>
        ) : null}
        {connection?.history === 'unavailable' && state === 'active' ? (
          <Muted>History unavailable. New message sync is active.</Muted>
        ) : null}
        {connection?.syncIssue ? <Notice>{syncIssueText[connection.syncIssue]}</Notice> : null}
        {settings.data.bindingError ? (
          <Notice error>
            Restore the Person phone field and the Conversation Message medium to connect WhatsApp.
          </Notice>
        ) : null}
        {error ? <Notice error>{error}</Notice> : null}
        {admin && ready ? (
          <form
            aria-label="WhatsApp setup"
            onSubmit={(event) => {
              event.preventDefault();
              void act(async () => {
                const result = await api.whatsAppSetup(history);
                navigation.assign(result.url);
              });
            }}
          >
            <Stack>
              <Muted>
                Sync one-to-one text from your existing WhatsApp Business number when the customer
                has one matching Person in this workspace. Workspace members and agents with access
                to the conversation can read its messages. Imported conversations remain after
                disconnect.
              </Muted>
              <Muted>
                Meta unlinks companion devices during signup. Relink supported devices afterward.
                Existing broadcast lists become read-only, and messages from some clients will only
                appear in WhatsApp.
              </Muted>
              <fieldset>
                <legend>Message history</legend>
                <Radio
                  name={id}
                  checked={!history}
                  onChange={() => setHistory(false)}
                  label="Sync new messages"
                />
                <Radio
                  name={id}
                  checked={history}
                  onChange={() => setHistory(true)}
                  label="Also import eligible onboarding history"
                />
              </fieldset>
              <Row>
                <Button
                  type="submit"
                  disabled={busy || settings.data.bindingError || !settings.data.available}
                >
                  Continue to WhatsApp
                </Button>
              </Row>
            </Stack>
          </form>
        ) : null}
        {admin && connection && !ready ? (
          <>
            <Row>
              {state === 'verified' && review ? (
                <Button type="button" onClick={() => setReviewing(true)} disabled={busy}>
                  Review extension access
                </Button>
              ) : null}
              {state === 'setup' || state === 'attention' ? (
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => void act(() => api.whatsAppVerify())}
                >
                  {state === 'attention' ? 'Reverify number' : 'Check signup'}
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
                  Reauthorize in WhatsApp
                </Button>
              ) : null}
              {state === 'active' ? (
                <Button
                  type="button"
                  disabled={busy}
                  onClick={() => void act(() => api.whatsAppReplies(!connection.replies))}
                >
                  {connection.replies ? 'Disable replies' : 'Enable replies'}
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
                  ? 'Retry provider cleanup'
                  : state === 'setup' || state === 'verified'
                    ? 'Cancel signup'
                    : 'Disconnect'}
              </Button>
            </Row>
            {confirm ? (
              <Stack>
                <p>
                  Disconnecting stops imports and replies. Saved conversations keep their existing
                  access and deletion controls.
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
                    Confirm disconnect
                  </Button>
                  <Button type="button" variant="outline" onClick={() => setConfirm(false)}>
                    Keep connection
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
