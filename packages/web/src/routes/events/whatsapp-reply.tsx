import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { RetainerApiError } from '@retainer/sdk';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { api, canMutate, useWorkspace, type WhatsAppAttempt } from '../../api/client.js';
import { Button, Muted, Notice, Row, Stack } from '../../ui/index.js';
import { SUBMIT_SHORTCUT, submitOnShortcut } from '../../ui/keyboard.js';
import { usePageShortcuts } from '../../ui/shortcut-page.js';

const consentLabel = {
  needed: msg`Consent needed`,
  opted_in: msg`Opted in`,
  withdrawn: msg`Withdrawn`,
};
const attemptLabel: Record<WhatsAppAttempt['state'], MessageDescriptor> = {
  pending: msg`Pending`,
  accepted: msg`Accepted`,
  failed: msg`Failed`,
  unconfirmed: msg`Send unconfirmed. Check the Business App before sending again.`,
  acknowledged: msg`Business App check acknowledged. The previous send remains unconfirmed.`,
};

const replyBlockers = {
  recipient_unlinked: msg`The recipient is no longer uniquely associated with this Person.`,
  business_disconnected: msg`The business number is disconnected.`,
  replies_disabled: msg`Workspace replies are disabled.`,
  window_closed: msg`The customer service window is closed.`,
  consent_required: msg`Current customer consent is required.`,
};

export function WhatsAppReply({ eventId }: { eventId: string }) {
  const { t, i18n } = useLingui();
  const { session } = useWorkspace();
  const writable = canMutate(session) && session.person;
  const queryClient = useQueryClient();
  const key = [session.workspace.id, 'whatsapp-reply', eventId];
  const reply = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api.whatsAppReply(eventId, signal),
    enabled: session.actor.type === 'user' && session.person,
    refetchInterval: 5000,
    retry: false,
  });
  const draftId = useId();
  const evidenceId = useId();
  const dateId = useId();
  const [draft, setDraft] = useState('');
  const [interrupted, setInterrupted] = useState<{ id: string; text: string }>();
  const [draftError, setDraftError] = useState<MessageDescriptor>();
  const [attempt, setAttempt] = useState<WhatsAppAttempt>();
  const [acknowledging, setAcknowledging] = useState(false);
  const [sending, setSending] = useState(false);
  const [consent, setConsent] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [consentError, setConsentError] = useState<MessageDescriptor>();
  const data = reply.data;
  const observedAttempt = data?.attempts.find((row) => row.id === interrupted?.id);
  useEffect(() => {
    if (!interrupted || !observedAttempt || observedAttempt.state === 'pending') return;
    setAttempt(observedAttempt);
    setInterrupted(undefined);
    if (observedAttempt.state === 'accepted')
      setDraft((current) => (current === interrupted.text ? '' : current));
  }, [interrupted, observedAttempt]);

  const status =
    data?.attempts.find((row) => row.id === attempt?.id) ?? attempt ?? data?.attempts[0];
  const unresolved =
    !!interrupted ||
    data?.unresolved ||
    data?.attempts.some((row) => row.state === 'unconfirmed' || row.state === 'pending') ||
    status?.state === 'unconfirmed' ||
    status?.state === 'pending';
  const canSend = !!data && writable && !data.reason && !unresolved && !sending;
  usePageShortcuts(
    canSend ? { label: t`Event`, entries: [[t`Send WhatsApp reply`, SUBMIT_SHORTCUT]] } : undefined,
  );
  if (!data) return null;

  const acknowledgeableSendId =
    data.acknowledgeableSendId ??
    (status?.state === 'unconfirmed' && data.attempts.some((row) => row.id === status.id)
      ? status.id
      : null);
  const retryable =
    interrupted &&
    !data.attempts.some((row) => row.id === interrupted.id) &&
    !data.unresolved &&
    !data.reason;

  function sendReply(requestId: string, text: string) {
    setSending(true);
    setDraftError(undefined);
    void api
      .whatsAppSend(eventId, text, requestId)
      .then((result) => {
        setInterrupted(undefined);
        setAttempt(result);
        if (result.state === 'accepted') setDraft((current) => (current === text ? '' : current));
        if (result.reason)
          setDraftError(
            msg`The reply was not accepted. Check the delivery status before trying again.`,
          );
      })
      .catch((error: Error) => {
        if (error instanceof RetainerApiError && error.status < 500) {
          setInterrupted(undefined);
          setAttempt((current) => (current?.id === requestId ? undefined : current));
          setDraftError(
            msg`Couldn’t confirm the reply update. Check the Business App and the current status before trying again.`,
          );
        } else {
          setInterrupted({ id: requestId, text });
          setAttempt({ id: requestId, state: 'unconfirmed' });
        }
      })
      .finally(() => {
        setSending(false);
        void queryClient.invalidateQueries({ queryKey: key });
        void queryClient.invalidateQueries({ queryKey: [session.workspace.id, 'event-content'] });
      });
  }

  function openConsent(affirmative: boolean) {
    setConsent(affirmative);
    setConsentError(undefined);
  }

  return (
    <Stack>
      <Muted>
        <Trans>
          {data.business} to {data.recipient}
        </Trans>
      </Muted>
      <p role="status">{i18n._(consentLabel[data.consent])}</p>
      {writable ? (
        <>
          <Row>
            <Button type="button" variant="outline" onClick={() => openConsent(true)}>
              <Trans>Record opt-in</Trans>
            </Button>
            <Button type="button" variant="outline" onClick={() => openConsent(false)}>
              <Trans>Record withdrawal</Trans>
            </Button>
          </Row>
          {consent !== undefined ? (
            <form
              aria-label={consent ? t`Customer opt-in` : t`Customer withdrawal`}
              onSubmit={(event) => {
                event.preventDefault();
                const fields = new FormData(event.currentTarget);
                const date = new Date(String(fields.get('givenAt')));
                if (!Number.isFinite(date.getTime())) {
                  setConsentError(msg`Enter the date and time of the customer’s decision.`);
                  return;
                }
                setSaving(true);
                setConsentError(undefined);
                void api
                  .whatsAppConsent(eventId, {
                    affirmative: consent,
                    evidence: String(fields.get('evidence')).trim(),
                    givenAt: date.toISOString(),
                  })
                  .then(() => {
                    setConsent(undefined);
                    return queryClient.invalidateQueries({ queryKey: key });
                  })
                  .catch(() =>
                    setConsentError(
                      msg`Couldn’t confirm the consent update. Check the customer’s current consent before trying again.`,
                    ),
                  )
                  .finally(() => setSaving(false));
              }}
            >
              <Stack>
                <div>
                  <label className="block" htmlFor={dateId}>
                    {consent ? t`When the customer opted in` : t`When the customer withdrew`}
                  </label>
                  <input
                    className="rounded border bg-background p-2"
                    type="datetime-local"
                    step={1}
                    id={dateId}
                    name="givenAt"
                    required
                  />
                </div>
                <div>
                  <label className="block" htmlFor={evidenceId}>
                    <Trans>How the customer communicated their decision</Trans>
                  </label>
                  <textarea
                    className="w-full rounded border bg-background p-2"
                    id={evidenceId}
                    name="evidence"
                    maxLength={2000}
                    required
                  />
                </div>
                {consentError ? <Notice error>{i18n._(consentError)}</Notice> : null}
                <Row>
                  <Button type="submit" disabled={saving}>
                    {consent ? t`Save opt-in` : t`Save withdrawal`}
                  </Button>
                  <Button type="button" variant="outline" onClick={() => setConsent(undefined)}>
                    <Trans>Cancel</Trans>
                  </Button>
                </Row>
              </Stack>
            </form>
          ) : null}
          <form
            aria-label={t`WhatsApp reply`}
            onSubmit={(event) => {
              event.preventDefault();
              if (!canSend) return;
              if (!draft.trim() || [...draft].length > 4096) {
                setDraftError(msg`Enter between 1 and 4,096 characters.`);
                return;
              }
              sendReply(crypto.randomUUID(), draft);
            }}
          >
            <Stack>
              <div>
                <label className="block" htmlFor={draftId}>
                  <Trans>Reply</Trans>
                </label>
                <textarea
                  className="w-full rounded border bg-background p-2"
                  id={draftId}
                  onKeyDown={submitOnShortcut}
                  rows={3}
                  required
                  value={draft}
                  aria-invalid={draftError ? true : undefined}
                  aria-describedby={draftError ? `${draftId}-error` : undefined}
                  onChange={(event) => {
                    setDraft(event.target.value);
                    setDraftError(undefined);
                  }}
                />
              </div>
              {draftError ? (
                <div id={`${draftId}-error`}>
                  <Notice error>{i18n._(draftError)}</Notice>
                </div>
              ) : null}
              {data.reason ? (
                <Muted>
                  {i18n._(
                    data.reasonCode
                      ? replyBlockers[data.reasonCode]
                      : msg`Sending is unavailable. Check the customer’s consent, connection and reply window.`,
                  )}
                </Muted>
              ) : null}
              {unresolved && !status ? (
                <Notice warning>
                  <Trans>A previous send is unresolved. Check the Business App.</Trans>
                </Notice>
              ) : null}
              <Row>
                <Button
                  type="submit"
                  disabled={!canSend}
                  shortcut={canSend ? SUBMIT_SHORTCUT : null}
                >
                  <Trans>Send</Trans>
                </Button>
                {!data.open || status?.state === 'unconfirmed' || acknowledgeableSendId ? (
                  <a
                    className="underline"
                    href={`https://wa.me/${data.recipient.slice(1)}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <Trans>Continue in WhatsApp Business</Trans>
                  </a>
                ) : null}
              </Row>
              {status ? <p role="status">{i18n._(attemptLabel[status.state])}</p> : null}
              {retryable ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={sending}
                  onClick={() => sendReply(interrupted.id, interrupted.text)}
                >
                  <Trans>Retry the same reply</Trans>
                </Button>
              ) : null}
              {acknowledgeableSendId ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={acknowledging}
                  onClick={() => {
                    setAcknowledging(true);
                    setDraftError(undefined);
                    void api
                      .whatsAppAcknowledgeSend(eventId, acknowledgeableSendId)
                      .then(() => queryClient.invalidateQueries({ queryKey: key }))
                      .catch(() =>
                        setDraftError(
                          msg`Couldn’t confirm the reply update. Check the Business App and the current status before trying again.`,
                        ),
                      )
                      .finally(() => setAcknowledging(false));
                  }}
                >
                  <Trans>I checked the Business App</Trans>
                </Button>
              ) : null}
              {status?.state === 'failed' && status.text && !draft ? (
                <Row>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setDraft(status.text ?? '')}
                  >
                    <Trans>Restore failed reply</Trans>
                  </Button>
                </Row>
              ) : null}
            </Stack>
          </form>
        </>
      ) : null}
    </Stack>
  );
}
