import { RetainerApiError } from '@retainer/sdk';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import { api, canMutate, useWorkspace, type WhatsAppAttempt } from '../../api/client.js';
import { Button, Muted, Notice, Row, Stack } from '../../ui/index.js';
import { SUBMIT_SHORTCUT, submitOnShortcut } from '../../ui/keyboard.js';
import { usePageShortcuts } from '../../ui/shortcut-page.js';

const consentLabel = {
  needed: 'Consent needed',
  opted_in: 'Opted in',
  withdrawn: 'Withdrawn',
};
const attemptLabel: Record<WhatsAppAttempt['state'], string> = {
  pending: 'Pending',
  accepted: 'Accepted',
  failed: 'Failed',
  unconfirmed: 'Send unconfirmed. Check the Business App before sending again.',
  acknowledged: 'Business App check acknowledged. The previous send remains unconfirmed.',
};

export function WhatsAppReply({ eventId }: { eventId: string }) {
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
  const [draftError, setDraftError] = useState('');
  const [attempt, setAttempt] = useState<WhatsAppAttempt>();
  const [acknowledging, setAcknowledging] = useState(false);
  const [sending, setSending] = useState(false);
  const [consent, setConsent] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [consentError, setConsentError] = useState('');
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
    canSend ? { label: 'Event', entries: [['Send WhatsApp reply', SUBMIT_SHORTCUT]] } : undefined,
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
    setDraftError('');
    void api
      .whatsAppSend(eventId, text, requestId)
      .then((result) => {
        setInterrupted(undefined);
        setAttempt(result);
        if (result.state === 'accepted') setDraft((current) => (current === text ? '' : current));
        if (result.reason) setDraftError(result.reason);
      })
      .catch((error: Error) => {
        if (error instanceof RetainerApiError && error.status < 500) {
          setInterrupted(undefined);
          setAttempt((current) => (current?.id === requestId ? undefined : current));
          setDraftError(error.message);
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
    setConsentError('');
  }

  return (
    <Stack>
      <Muted>
        {data.business} to {data.recipient}
      </Muted>
      <p role="status">{consentLabel[data.consent]}</p>
      {writable ? (
        <>
          <Row>
            <Button type="button" variant="outline" onClick={() => openConsent(true)}>
              Record opt-in
            </Button>
            <Button type="button" variant="outline" onClick={() => openConsent(false)}>
              Record withdrawal
            </Button>
          </Row>
          {consent !== undefined ? (
            <form
              aria-label={consent ? 'Customer opt-in' : 'Customer withdrawal'}
              onSubmit={(event) => {
                event.preventDefault();
                const fields = new FormData(event.currentTarget);
                const date = new Date(String(fields.get('givenAt')));
                if (!Number.isFinite(date.getTime())) {
                  setConsentError('Enter the date and time of the customer’s decision.');
                  return;
                }
                setSaving(true);
                setConsentError('');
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
                  .catch((error: Error) => setConsentError(error.message))
                  .finally(() => setSaving(false));
              }}
            >
              <Stack>
                <div>
                  <label className="block" htmlFor={dateId}>
                    When the customer {consent ? 'opted in' : 'withdrew'}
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
                    How the customer communicated their decision
                  </label>
                  <textarea
                    className="w-full rounded border bg-background p-2"
                    id={evidenceId}
                    name="evidence"
                    maxLength={2000}
                    required
                  />
                </div>
                {consentError ? <Notice error>{consentError}</Notice> : null}
                <Row>
                  <Button type="submit" disabled={saving}>
                    Save {consent ? 'opt-in' : 'withdrawal'}
                  </Button>
                  <Button type="button" variant="outline" onClick={() => setConsent(undefined)}>
                    Cancel
                  </Button>
                </Row>
              </Stack>
            </form>
          ) : null}
          <form
            aria-label="WhatsApp reply"
            onSubmit={(event) => {
              event.preventDefault();
              if (!canSend) return;
              if (!draft.trim() || [...draft].length > 4096) {
                setDraftError('Enter between 1 and 4,096 characters.');
                return;
              }
              sendReply(crypto.randomUUID(), draft);
            }}
          >
            <Stack>
              <div>
                <label className="block" htmlFor={draftId}>
                  Reply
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
                    setDraftError('');
                  }}
                />
              </div>
              {draftError ? (
                <div id={`${draftId}-error`}>
                  <Notice error>{draftError}</Notice>
                </div>
              ) : null}
              {data.reason ? <Muted>{data.reason}</Muted> : null}
              {unresolved && !status ? (
                <Notice>A previous send is unresolved. Check the Business App.</Notice>
              ) : null}
              <Row>
                <Button
                  type="submit"
                  disabled={!canSend}
                  shortcut={canSend ? SUBMIT_SHORTCUT : null}
                >
                  Send
                </Button>
                {!data.open || status?.state === 'unconfirmed' || acknowledgeableSendId ? (
                  <a
                    className="underline"
                    href={`https://wa.me/${data.recipient.slice(1)}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Continue in WhatsApp Business
                  </a>
                ) : null}
              </Row>
              {status ? <p role="status">{attemptLabel[status.state]}</p> : null}
              {retryable ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={sending}
                  onClick={() => sendReply(interrupted.id, interrupted.text)}
                >
                  Retry the same reply
                </Button>
              ) : null}
              {acknowledgeableSendId ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={acknowledging}
                  onClick={() => {
                    setAcknowledging(true);
                    setDraftError('');
                    void api
                      .whatsAppAcknowledgeSend(eventId, acknowledgeableSendId)
                      .then(() => queryClient.invalidateQueries({ queryKey: key }))
                      .catch((error: Error) => setDraftError(error.message))
                      .finally(() => setAcknowledging(false));
                  }}
                >
                  I checked the Business App
                </Button>
              ) : null}
              {status?.state === 'failed' && status.text && !draft ? (
                <Row>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setDraft(status.text ?? '')}
                  >
                    Restore failed reply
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
