import { msg, plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { VoicePublicationReview } from '@retainer/sdk';
import type { VoiceAgentDefinition } from '@retainer/shared';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { Button, Notice } from '../../ui/index.js';
import { Decide, DecisionCard, type DecisionRow, linkClass } from '../jobs/decision.js';
import { Clamped } from '../jobs/how.js';
import { voiceBlockerText } from './preview.js';
import { actionSentences, callLengthText } from './words.js';

export type VoiceDecisionAction = 'allow' | 'decline' | 'request' | 'publish';

export function VoiceDecisionButtons({
  review,
  edit,
  others,
  busy,
  onAction,
  reviewing = false,
}: {
  review?: VoicePublicationReview;
  edit: boolean;
  others: string;
  busy: boolean;
  onAction: (action: VoiceDecisionAction) => void;
  /** The decision page is already the destination of Review. */
  reviewing?: boolean;
}) {
  const { t } = useLingui();
  if (!review) return null;
  const { actions } = review;
  if (actions.review.ok && review.requestId && !reviewing)
    return (
      <Link
        className={linkClass}
        to="/automations/decide/$requestId"
        params={{ requestId: review.requestId }}
      >
        <Trans>Review</Trans>
      </Link>
    );
  if (actions.allow.ok || actions.decline.ok)
    return (
      <>
        {actions.allow.ok && (
          <Decide disabled={busy} onClick={() => onAction('allow')}>
            <Trans>Allow</Trans>
          </Decide>
        )}
        {actions.decline.ok && (
          <Button touch disabled={busy} onClick={() => onAction('decline')}>
            <Trans>Decline</Trans>
          </Button>
        )}
      </>
    );
  if (actions.request.ok)
    return (
      <Decide disabled={busy} onClick={() => onAction('request')}>
        <Trans>Ask {others} for access</Trans>
      </Decide>
    );
  if (actions.publish.ok)
    return (
      <Decide disabled={busy} onClick={() => onAction('publish')}>
        {edit ? t`Apply changes` : t`Turn on`}
      </Decide>
    );
  return null;
}

/** A phone agent waiting to be turned on, changed, or let use an account. */
export function VoiceDecisionCard({
  definition,
  review,
  edit,
  access,
  others,
  uses,
  error,
  primary,
  secondary,
  details,
  children,
  afterCallRows = [],
}: {
  definition: VoiceAgentDefinition;
  review: VoicePublicationReview | undefined;
  /** It changes a phone agent that is already on. */
  edit: boolean;
  access: 'own' | 'ask' | 'waiting' | null;
  /** The other account owners it needs, by name. */
  others: string;
  uses?: string | undefined;
  error: Error | null;
  primary: ReactNode;
  secondary?: ReactNode;
  details: ReactNode;
  children?: ReactNode;
  afterCallRows?: readonly DecisionRow[];
}) {
  const { t, i18n } = useLingui();
  const { name, actions, voice, instructions } = definition;
  const lines = review?.lines ?? [];
  const title =
    access === 'own'
      ? t`Let ${name} use your account?`
      : access === 'waiting'
        ? t`Waiting for ${others}`
        : edit
          ? t`Apply changes to ${name}?`
          : t`Turn on ${name}?`;
  return (
    <DecisionCard
      eyebrow={t`Phone agent`}
      title={title}
      text={
        access === 'ask' ? (
          t`It uses accounts of ${others}, who must allow it first.`
        ) : access === 'waiting' ? (
          `${others} must allow it to use their account.`
        ) : (
          <Clamped text={instructions} />
        )
      }
      rows={[
        ...(lines.length
          ? [{ label: t`Answers`, value: <bdi dir="ltr">{lines.join(', ')}</bdi> }]
          : []),
        { label: t`Says first`, value: <bdi>{voice.greeting}</bdi> },
        ...(actions.length
          ? [{ label: t`Can do`, value: actionSentences(actions).join(' ') }]
          : []),
        ...(uses ? [{ label: t`Uses`, value: uses }] : []),
        { label: t`Each call`, value: callLengthText(voice.maxSeconds, i18n) },
        ...afterCallRows,
        ...(edit && review && (review.followUps || review.outbound)
          ? [
              {
                label: t`Also affects`,
                value: [
                  review.followUps
                    ? i18n._(
                        msg`${plural(review.followUps, { one: '# after-call automation', other: '# after-call automations' })}`,
                      )
                    : null,
                  review.outbound
                    ? i18n._(
                        msg`${plural(review.outbound, { one: '# automation that calls people', other: '# automations that call people' })}`,
                      )
                    : null,
                ]
                  .filter(Boolean)
                  .join(', '),
              },
            ]
          : []),
      ]}
      actions={
        <>
          {primary}
          {secondary}
          {details}
        </>
      }
    >
      {children}
      {review?.blocker ? <Notice error>{voiceBlockerText(review.blocker, i18n)}</Notice> : null}
      {review?.declinedOwners.length ? (
        <Notice>
          <Trans>{review.declinedOwners.join(', ')} declined access.</Trans>
        </Notice>
      ) : null}
      {error ? (
        <Notice
          error
        >{t`Couldn’t confirm your decision. Reload and check the decision status before trying again.`}</Notice>
      ) : null}
    </DecisionCard>
  );
}
